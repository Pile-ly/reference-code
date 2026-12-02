// The in-browser fake of the simple-db-v3 service that `@pilely/core`'s
// mock runtime routes to in mock mode. It answers each of the 12 routes
// this package's wrapper calls with the JSON the real service returns. The
// database, its tables and its records live in memory (and persist through
// the core store). Reached only from the `isMockMode()` branch in api.ts,
// so a production build carries none of it.
//
// First use. The database is created by the first call that needs it, and
// a table no `tables/create` made is created by the first record call that
// names it: mock mode needs no setup step. Such a first-use table is open
// (below) and loose: it types a column from the first value written to it,
// and a condition may name a column it has not seen yet (it reads `null`).
// A table made with `tables/create` is strict, as on the service: an
// unknown column, a value of the wrong type and a condition naming an
// unknown column are `400 bad_request`. `tables/create` under the name of
// a first-use table makes that table the declared one, rows kept.
//
// Callers. The signed-in mock user owns the database and reaches every row
// through every route. A signed-out visitor gets the uniform 404 on the
// owner's routes and is admitted to a record or file route only by a policy
// naming the anonymous group, on the rows its `rows` holds on; they never
// update or delete, cannot send `key`, cannot name `_submitter_user_id` in
// `where`, and never see `_submitter_user_id`. The two platform-wide groups
// answer under the fixed test ids `@pilely/simple-group`'s fake names
// (`MOCK_ANON_GROUP`, `MOCK_AUTH_GROUP`). The fake has no group membership
// data: any other group holds nobody, so its policies admit no one and a
// `deny_group` denies no one, and a group's ownership is not checked. A
// first-use table carries the authenticated group with `""` on every API
// and the anonymous group on `records/list`, `records/get` and
// `files/download`.
//
// Conditions (`where`, a policy's `rows`, `if`) are read by the service's
// grammar and held on each row in memory (mock_condition.ts): every
// comparison, `IN`, `BETWEEN`, `LIKE`, `IS NULL`, `AND` / `OR` / `NOT`,
// brackets and the four functions, with the service's type rules and
// limits.
//
// Not modelled: storage nodes (never `no_node`, `node_unavailable`,
// `write_busy` or `query_timeout`), billing and the storage allowance
// (never `storage_over_quota`, `storage_exceeded`, `quota_unavailable` or
// `out_of_traffic_credits`), rate limits, the 20-changes cap of one
// `tables/update`, and a file size cap (file storage's, not the service's).
// A deleted database is gone at once.
//
// File columns: `upload/start` answers a ticket whose link the fake itself
// stands behind; the wrapper hands the bytes to `MOCK_UPLOAD_PATH` through
// the mock runtime, never the network. Bytes are memory-only: after a
// reload a file field keeps its metadata and `file_urls` adds no `url`.

import type { MockReply, MockSeed, MockServiceContext, MockServiceFactory } from "@pilely/core";

import { compareSortValues, conditionHolds, parseCondition } from "./mock_condition.js";
import type { ConditionExpr, ConditionScope } from "./mock_condition.js";
import { DB_POLICY_KEYS, NIL_SUBMITTER_ID } from "./types.js";
import type { DbApp, DbColumn, DbColumnType, DbPolicies, DbPolicyKey, DbTable } from "./types.js";

/** Unique to this fake, so a production bundle can be grepped for its
 *  absence. */
const MARKER = "pilely-mock-fake:simple-db-v3";

/** Where the wrapper sends a file's bytes in mock mode, with the upload id
 *  appended: a path on this fake, reached through the mock runtime. */
export const MOCK_UPLOAD_PATH = "/mock-storage/blobs/";

/** The host of the links the fake hands out where `blob:` links do not
 *  exist. `.invalid` never resolves and nothing ever fetches it. */
const MOCK_STORAGE_ORIGIN = "https://mock-storage.pilely.invalid";

/** The fixed test ids of the two platform-wide groups, the ones
 *  `@pilely/simple-group`'s fake answers on `groups/anonymous` and
 *  `groups/authenticated`. Not the production ids. */
export const MOCK_ANON_GROUP = "mockAnonymousGroup0001";
export const MOCK_AUTH_GROUP = "mockAuthenticatedGrp01";

const UPLOAD_LINK_MS = 5 * 60 * 1000;
const UPLOAD_GRACE_MS = 60 * 60 * 1000;
const MAX_CONTENT_TYPE_LENGTH = 255;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_FIELDS_BYTES = 16 * 1024;
const MAX_INC_KEYS = 64;
const MAX_INDEXES = 10;
const INTEGER_LIMIT = 2 ** 63;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const RECORD_KEY = /^[A-Za-z0-9_\-.:@/+]{1,200}$/;
const CONTENT_TYPE = /^[\x21-\x7e]+$/;
const CURSOR_PREFIX = "m3.";
const COLUMN_TYPES: readonly DbColumnType[] = ["text", "integer", "real", "boolean", "json", "file"];
const INDEXABLE: readonly DbColumnType[] = ["text", "integer", "real", "boolean"];
const CREATED_AT = "_created_at_ms";
const UPDATED_AT = "_updated_at_ms";
const UPLOAD_NOT_USABLE_REASON =
  "this upload cannot be attached: it is unknown, already used, expired, or was started by another caller or for another table or column";

type Row = Record<string, unknown> & {
  id: string;
  _submitter_user_id: string;
  _created_at_ms: number;
  _updated_at_ms: number;
  _version: number;
  _key: string | null;
};

interface TableState extends DbTable {
  /** `true` on a table created on first use: it types columns from the
   *  values written to it. */
  loose?: boolean;
  records: Row[];
}

interface AppState extends DbApp {
  /** `true` until `apps/{app_id}/create` is called on a database the fake
   *  created on first use. */
  implicit?: boolean;
  tables: Record<string, TableState>;
}

interface DbState {
  apps: Record<string, AppState>;
}

interface StoredFile {
  file_id: string;
  content_type: string;
  size_bytes: number;
}

/** One `upload/start` ticket, held in memory. */
interface PendingUpload {
  caller: string;
  appId: string;
  table: string;
  column: string;
  contentType: string;
  expiresAt: number;
  bytes: Blob | null;
  attached: boolean;
}

/** The checked file fields of one record write. */
interface Attach {
  fields: Record<string, unknown>;
  /** Uses the tickets up; given the row an update changes, drops the files
   *  it replaces. */
  commit(replacing?: Row): void;
}

/** Which rows of a table a caller reaches through one API: every row (the
 *  owner), or the rows one of the admitting policies' conditions holds on. */
type Reach = "every" | (ConditionExpr | null)[];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUploadRef(value: unknown): value is { upload: string } {
  return isObject(value) && typeof value.upload === "string" && Object.keys(value).length === 1;
}

function isStoredFile(value: unknown): value is StoredFile {
  return isObject(value) && typeof value.file_id === "string";
}

function inferType(value: unknown): DbColumnType {
  if (typeof value === "string") return "text";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "real";
  return isUploadRef(value) ? "file" : "json";
}

function fitsType(type: DbColumnType, value: unknown): boolean {
  switch (type) {
    case "text":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "real":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    default:
      return true;
  }
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function encodeCursor(value: unknown): string {
  return CURSOR_PREFIX + btoa(encodeURIComponent(JSON.stringify(value)));
}

function decodeCursor(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.startsWith(CURSOR_PREFIX)) return null;
  try {
    const value: unknown = JSON.parse(decodeURIComponent(atob(raw.slice(CURSOR_PREFIX.length))));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function openPolicies(): DbPolicies {
  const everyone = () => [{ group: MOCK_AUTH_GROUP, rows: "" }];
  const readers = () => [
    { group: MOCK_ANON_GROUP, rows: "" },
    { group: MOCK_AUTH_GROUP, rows: "" },
  ];
  return {
    "records/list": readers(),
    "records/get": readers(),
    "records/create": everyone(),
    "records/update": everyone(),
    "records/delete": everyone(),
    "files/upload/start": everyone(),
    "files/download": readers(),
  };
}

function tablePayload(table: TableState): DbTable {
  return {
    name: table.name,
    columns: cloneJson(table.columns),
    policies: cloneJson(table.policies),
    deny_group: table.deny_group,
    indexes: [...table.indexes],
    created_at_ms: table.created_at_ms,
  };
}

function appPayload(app: AppState): DbApp {
  return { app_id: app.app_id, owner_handle: app.owner_handle, created_time_stamp: app.created_time_stamp };
}

/** The value a read returns for `name`: what the row holds, else the
 *  column's default, else `null`. */
function readField(table: TableState, row: Row, name: string): unknown {
  const value = row[name];
  if (value !== undefined) return value;
  const column = table.columns.find((c) => c.name === name);
  return column?.default !== undefined ? column.default : null;
}

function scopeOf(table: TableState, callerId: boolean, submitter: boolean): ConditionScope {
  return {
    callerId,
    submitter,
    columnType: (name) => table.columns.find((c) => c.name === name)?.type ?? (table.loose ? "any" : null),
  };
}

export const createSimpleDbV3Fake: MockServiceFactory = (ctx: MockServiceContext) => {
  const state: DbState = ctx.load<DbState>() ?? { apps: {} };
  const save = () => ctx.save(state);
  const uploads = new Map<string, PendingUpload>();
  const fileBytes = new Map<string, Blob>();
  const fileUrls = new Map<string, string>();

  const bad = (reason: string): MockReply => ctx.refuse(400, "bad_request", reason);
  /** The uniform 404, with the body the service answers in JSON. */
  const notFound = (): MockReply => ctx.refuse(404, "not_found", "not found");

  /** The owner is the signed-in mock user; everyone else in mock mode is a
   *  signed-out visitor. */
  const isOwner = (): boolean => ctx.user() !== null;
  const callerId = (): string | null => (isOwner() ? (ctx.user()?.id ?? ctx.appId) : null);
  /** Who a ticket or a cursor belongs to: every signed-out visitor is one
   *  caller. */
  const callerTag = (): string => callerId() ?? "visitor";

  /** A `blob:` link to a file's bytes, minted once per file; `null` when
   *  the bytes are gone (they do not survive a reload). */
  function fileUrl(file: StoredFile): string | null {
    const bytes = fileBytes.get(file.file_id);
    if (!bytes) return null;
    let url = fileUrls.get(file.file_id);
    if (!url) {
      url =
        typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(bytes)
          : `${MOCK_STORAGE_ORIGIN}/blobs/${file.file_id}`;
      fileUrls.set(file.file_id, url);
    }
    return url;
  }

  /** Drops a removed file's bytes and link. */
  function dropFile(value: unknown): void {
    if (!isStoredFile(value)) return;
    fileBytes.delete(value.file_id);
    const url = fileUrls.get(value.file_id);
    if (url && url.startsWith("blob:")) URL.revokeObjectURL(url);
    fileUrls.delete(value.file_id);
  }

  function dropRowFiles(table: TableState, row: Row): void {
    for (const column of table.columns) {
      if (column.type === "file") dropFile(row[column.name]);
    }
  }

  function ensureApp(): AppState {
    let app = state.apps[ctx.appId];
    if (!app) {
      app = {
        app_id: ctx.appId,
        owner_handle: ctx.user()?.handle ?? "mock_user",
        created_time_stamp: ctx.now(),
        implicit: true,
        tables: {},
      };
      state.apps[ctx.appId] = app;
    }
    return app;
  }

  /** The table a record or file route names; made, open and loose, on
   *  first use. */
  function ensureTable(app: AppState, name: string): TableState {
    let table = app.tables[name];
    if (!table) {
      table = {
        name,
        columns: [],
        policies: openPolicies(),
        deny_group: null,
        indexes: [],
        created_at_ms: ctx.now(),
        loose: true,
        records: [],
      };
      app.tables[name] = table;
    }
    return table;
  }

  /** The rows the caller reaches through `key`, or `null` when no policy
   *  admits them. */
  function reachOf(table: TableState, key: DbPolicyKey): Reach | null {
    if (isOwner()) return "every";
    const admitting = (table.policies[key] ?? []).filter((policy) => policy.group === MOCK_ANON_GROUP);
    if (admitting.length === 0) return null;
    return admitting.map((policy) => {
      const parsed = parseCondition(policy.rows, scopeOf(table, true, true));
      // A stored policy was checked when it was saved.
      return "condition" in parsed ? parsed.condition : null;
    });
  }

  function reaches(reach: Reach, table: TableState, row: Row): boolean {
    if (reach === "every") return true;
    return reach.some((condition) => conditionHolds(condition, (name) => readField(table, row, name), callerId()));
  }

  function recordPayload(table: TableState, row: Row, downloads: Reach | null | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = { id: row.id };
    const linked = downloads !== undefined && downloads !== null && reaches(downloads, table, row);
    for (const column of table.columns) {
      const value = readField(table, row, column.name);
      if (column.type === "file" && isStoredFile(value)) {
        const url = linked ? fileUrl(value) : null;
        out[column.name] = {
          file_id: value.file_id,
          content_type: value.content_type,
          size_bytes: value.size_bytes,
          ...(url !== null ? { url } : {}),
        };
      } else {
        out[column.name] = value;
      }
    }
    if (isOwner()) out._submitter_user_id = row._submitter_user_id;
    out._created_at_ms = row._created_at_ms;
    out._updated_at_ms = row._updated_at_ms;
    out._version = row._version;
    out._key = row._key;
    return out;
  }

  /** The body as an object holding only `allowed` fields; a missing body is
   *  `{}`. An unknown top-level field is a `400`, never ignored. */
  function bodyOf(body: unknown, allowed: readonly string[]): { body: Record<string, unknown> } | { refusal: MockReply } {
    if (body === undefined || body === null) return { body: {} };
    if (!isObject(body)) return { refusal: bad("the body must be a JSON object") };
    const unknown = Object.keys(body).find((key) => !allowed.includes(key));
    if (unknown !== undefined) return { refusal: bad(`unknown field \`${unknown}\``) };
    return { body };
  }

  function limitOf(body: Record<string, unknown>): number | null {
    if (body.limit === undefined) return DEFAULT_PAGE_SIZE;
    const limit = body.limit;
    return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_PAGE_SIZE ? limit : null;
  }

  /** One page of `sorted`, each row named by `keyOf`, bound to `what`. */
  function namePage<T>(
    sorted: T[],
    body: Record<string, unknown>,
    what: string,
    keyOf: (row: T) => string,
  ): { page: T[]; next_cursor: string | null } | { refusal: MockReply } {
    const limit = limitOf(body);
    if (limit === null) return { refusal: bad("limit must be between 1 and 100") };
    let start = 0;
    if (body.cursor !== undefined) {
      const cursor = decodeCursor(body.cursor);
      if (!cursor || cursor.what !== what || typeof cursor.after !== "string") {
        return { refusal: bad("the cursor is not one this list returned") };
      }
      const index = sorted.findIndex((row) => keyOf(row) === cursor.after);
      start = index < 0 ? sorted.length : index + 1;
    }
    const page = sorted.slice(start, start + limit);
    const last = page[page.length - 1];
    const more = start + limit < sorted.length && last !== undefined;
    return { page, next_cursor: more ? encodeCursor({ what, after: keyOf(last) }) : null };
  }

  // ── Table definitions ──────────────────────────────────────────────────

  function columnsOf(raw: unknown, taken: readonly DbColumn[]): DbColumn[] | { reason: string } {
    if (!Array.isArray(raw) || raw.length === 0) return { reason: "send at least one column" };
    const columns: DbColumn[] = [];
    for (const input of raw as unknown[]) {
      if (!isObject(input) || typeof input.name !== "string" || typeof input.type !== "string") {
        return { reason: 'a column is {"name": "<name>", "type": "<column type>", "default": <value>}' };
      }
      const extra = Object.keys(input).find((key) => !["name", "type", "default"].includes(key));
      if (extra !== undefined) return { reason: `unknown column field \`${extra}\`` };
      if (!NAME.test(input.name)) return { reason: `\`${input.name}\` is not a column name: ^[a-z][a-z0-9_]{0,63}$` };
      if (input.name === "id") return { reason: "a column may not be named `id`" };
      const type = COLUMN_TYPES.find((t) => t === input.type);
      if (!type) return { reason: `\`${input.type}\` is not a column type` };
      if ([...taken, ...columns].some((c) => c.name === input.name)) {
        return { reason: `the column \`${input.name}\` is named twice or already exists` };
      }
      const column: DbColumn = { name: input.name, type };
      if (input.default !== undefined && input.default !== null) {
        if (type === "file") return { reason: "a file column has no default" };
        if (!fitsType(type, input.default)) return { reason: `the default of \`${input.name}\` is not of type ${type}` };
        column.default = input.default;
      }
      columns.push(column);
    }
    return columns;
  }

  function policiesOf(raw: unknown, table: TableState): DbPolicies | { reason: string } {
    if (!isObject(raw)) return { reason: "policies must be an object" };
    const policies: DbPolicies = {};
    for (const [key, list] of Object.entries(raw)) {
      const policyKey = DB_POLICY_KEYS.find((k) => k === key);
      if (!policyKey) return { reason: `\`${key}\` is not a policy key` };
      if (!Array.isArray(list) || list.length === 0) return { reason: `policies of \`${key}\` must be a non-empty list` };
      const checked = [];
      for (const policy of list as unknown[]) {
        if (
          !isObject(policy) ||
          typeof policy.group !== "string" ||
          policy.group === "" ||
          typeof policy.rows !== "string" ||
          Object.keys(policy).length !== 2
        ) {
          return { reason: 'a policy is {"group": "<group id>", "rows": "<condition>"}, both required' };
        }
        const parsed = parseCondition(policy.rows, scopeOf(table, true, true));
        if ("reason" in parsed) return { reason: `policy of \`${key}\`: ${parsed.reason}` };
        checked.push({ group: policy.group, rows: policy.rows });
      }
      policies[policyKey] = checked;
    }
    return policies;
  }

  function denyGroupOf(raw: unknown): { group: string | null } | { reason: string } {
    if (raw === null) return { group: null };
    if (typeof raw !== "string" || raw === "") return { reason: "deny_group must be a group id or null" };
    if (raw === MOCK_ANON_GROUP || raw === MOCK_AUTH_GROUP) {
      return { reason: "deny_group cannot be a platform-wide group" };
    }
    return { group: raw };
  }

  function indexesOf(raw: unknown, columns: readonly DbColumn[]): string[] | { reason: string } {
    if (!Array.isArray(raw) || raw.some((name) => typeof name !== "string")) {
      return { reason: "indexes must be a list of names" };
    }
    const names = raw as string[];
    if (names.length > MAX_INDEXES) return { reason: `a table has at most ${MAX_INDEXES} indexes` };
    if (new Set(names).size !== names.length) return { reason: "an index is named twice" };
    for (const name of names) {
      if (name === CREATED_AT || name === UPDATED_AT) continue;
      const column = columns.find((c) => c.name === name);
      if (!column || !INDEXABLE.includes(column.type)) {
        return { reason: `\`${name}\` cannot be indexed: a text, integer, real or boolean column, _created_at_ms or _updated_at_ms` };
      }
    }
    return names;
  }

  function createTable(app: AppState, body: unknown): MockReply {
    const shaped = bodyOf(body, ["table", "columns", "policies", "deny_group", "indexes"]);
    if ("refusal" in shaped) return shaped.refusal;
    const input = shaped.body;
    if (typeof input.table !== "string" || !NAME.test(input.table)) {
      return bad("table must be a name: ^[a-z][a-z0-9_]{0,63}$");
    }
    const columns = columnsOf(input.columns, []);
    if ("reason" in columns) return bad(columns.reason);
    const table: TableState = {
      name: input.table,
      columns,
      policies: {},
      deny_group: null,
      indexes: [],
      created_at_ms: ctx.now(),
      records: [],
    };
    if (input.policies !== undefined) {
      const policies = policiesOf(input.policies, table);
      if ("reason" in policies) return bad(policies.reason);
      table.policies = policies;
    }
    if (input.deny_group !== undefined) {
      const deny = denyGroupOf(input.deny_group);
      if ("reason" in deny) return bad(deny.reason);
      table.deny_group = deny.group;
    }
    if (input.indexes !== undefined) {
      const indexes = indexesOf(input.indexes, columns);
      if ("reason" in indexes) return bad(indexes.reason);
      table.indexes = indexes;
    }
    const existing = app.tables[table.name];
    if (existing && !existing.loose) {
      return ctx.refuse(409, "table_exists", "the app already has a table of that name");
    }
    // A first-use table (a page read it before its create ran) becomes the
    // declared one and keeps its rows.
    if (existing) {
      table.records = existing.records;
      table.created_at_ms = existing.created_at_ms;
    }
    app.tables[table.name] = table;
    save();
    return ctx.ok({ ok: true, table: tablePayload(table) });
  }

  function updateTable(table: TableState, body: unknown): MockReply {
    const shaped = bodyOf(body, ["add_columns", "policies", "deny_group", "indexes"]);
    if ("refusal" in shaped) return shaped.refusal;
    const input = shaped.body;
    if (Object.keys(input).length === 0) {
      return bad("send at least one of add_columns, policies, deny_group and indexes");
    }
    // Every part is checked on a copy, so all parts succeed or none does.
    const next: TableState = { ...table, columns: [...table.columns] };
    if (input.add_columns !== undefined) {
      const added = columnsOf(input.add_columns, table.columns);
      if ("reason" in added) return bad(added.reason);
      next.columns.push(...added);
    }
    if (input.policies !== undefined) {
      const policies = policiesOf(input.policies, next);
      if ("reason" in policies) return bad(policies.reason);
      next.policies = policies;
    }
    if (input.deny_group !== undefined) {
      const deny = denyGroupOf(input.deny_group);
      if ("reason" in deny) return bad(deny.reason);
      next.deny_group = deny.group;
    }
    if (input.indexes !== undefined) {
      const indexes = indexesOf(input.indexes, next.columns);
      if ("reason" in indexes) return bad(indexes.reason);
      next.indexes = indexes;
    }
    Object.assign(table, next);
    save();
    return ctx.ok({ ok: true, table: tablePayload(table) });
  }

  // ── Files ──────────────────────────────────────────────────────────────

  function startUpload(app: AppState, table: TableState, column: string, body: unknown): MockReply {
    if (reachOf(table, "files/upload/start") === null) return notFound();
    const shaped = bodyOf(body, ["content_type"]);
    if ("refusal" in shaped) return shaped.refusal;
    const contentType = shaped.body.content_type;
    if (
      typeof contentType !== "string" ||
      contentType.length > MAX_CONTENT_TYPE_LENGTH ||
      !CONTENT_TYPE.test(contentType)
    ) {
      return bad("content_type must be 1 to 255 visible ASCII characters");
    }
    const declared = table.columns.find((c) => c.name === column);
    if (declared ? declared.type !== "file" : !table.loose || !NAME.test(column)) {
      return bad(`\`${column}\` is not a file column of the table`);
    }
    if (!declared) table.columns.push({ name: column, type: "file" });
    const uploadId = ctx.nanoid(22);
    const expiresAt = ctx.now() + UPLOAD_LINK_MS;
    uploads.set(uploadId, {
      caller: callerTag(),
      appId: app.app_id,
      table: table.name,
      column,
      contentType,
      expiresAt,
      bytes: null,
      attached: false,
    });
    save();
    return ctx.ok({
      ok: true,
      upload_id: uploadId,
      upload_url: `${MOCK_STORAGE_ORIGIN}/uploads/${uploadId}`,
      expires_at: expiresAt,
    });
  }

  /** The fake's stand-in for the `PUT` to file storage. Its refusals reach
   *  the caller as `upload_failed`, like file storage's own. */
  function receiveUpload(uploadId: string, form: FormData | null): MockReply {
    const upload = uploads.get(uploadId);
    const file = form?.get("file");
    const contentType = form?.get("content_type");
    if (!upload || upload.attached || ctx.now() >= upload.expiresAt || !(file instanceof Blob)) {
      return ctx.refuse(403, "upload_failed", "the upload link is unknown or has expired");
    }
    if (contentType !== upload.contentType) {
      return ctx.refuse(403, "upload_failed", "the upload's Content-Type is not the one upload/start was given");
    }
    upload.bytes = file;
    return ctx.ok({ ok: true });
  }

  /** Checks the file fields of a record write, changing nothing. */
  function attach(app: AppState, table: TableState, fields: Record<string, unknown>): Attach | { refusal: MockReply } {
    const resolved: Record<string, unknown> = { ...fields };
    const tickets: [string, PendingUpload][] = [];
    const fileColumns: string[] = [];
    for (const [name, value] of Object.entries(fields)) {
      if (table.columns.find((c) => c.name === name)?.type !== "file") continue;
      fileColumns.push(name);
      if (value === null) continue;
      if (!isUploadRef(value)) {
        return { refusal: bad(`file column \`${name}\` takes {"upload": "<upload_id>"} or null`) };
      }
      const upload = uploads.get(value.upload);
      if (
        !upload ||
        upload.attached ||
        ctx.now() >= upload.expiresAt + UPLOAD_GRACE_MS ||
        upload.caller !== callerTag() ||
        upload.appId !== app.app_id ||
        upload.table !== table.name ||
        upload.column !== name ||
        tickets.some(([, taken]) => taken === upload) ||
        !upload.bytes
      ) {
        return { refusal: bad(UPLOAD_NOT_USABLE_REASON) };
      }
      const fileId = ctx.nanoid(22);
      resolved[name] = { file_id: fileId, content_type: upload.contentType, size_bytes: upload.bytes.size };
      tickets.push([fileId, upload]);
    }
    return {
      fields: resolved,
      commit: (replacing?: Row) => {
        if (replacing) {
          for (const name of fileColumns) dropFile(replacing[name]);
        }
        for (const [fileId, upload] of tickets) {
          upload.attached = true;
          if (upload.bytes) fileBytes.set(fileId, upload.bytes);
        }
      },
    };
  }

  // ── Records ────────────────────────────────────────────────────────────

  /** The `fields` of a record write, checked against the table. A loose
   *  table learns a column from the first value written to it. */
  function fieldsOf(table: TableState, raw: unknown): { fields: Record<string, unknown> } | { refusal: MockReply } {
    if (raw === undefined) return { fields: {} };
    if (!isObject(raw)) return { refusal: bad("fields must be an object of {column: value}") };
    if (JSON.stringify(raw).length > MAX_FIELDS_BYTES) return { refusal: bad("fields is over 16 KB as JSON") };
    for (const [name, value] of Object.entries(raw)) {
      if (name === "id" || name.startsWith("_")) {
        return { refusal: bad(`\`${name}\` is set by the service and cannot be written`) };
      }
      let column = table.columns.find((c) => c.name === name);
      if (!column) {
        if (!table.loose || !NAME.test(name)) return { refusal: bad(`\`${name}\` is not a column of the table`) };
        if (value === null) continue;
        column = { name, type: inferType(value) };
        table.columns.push(column);
      }
      if (value === null || column.type === "file") continue;
      if (table.loose && column.type === "integer" && typeof value === "number") {
        // A loose column first seen with a whole number takes fractions too.
        if (!Number.isInteger(value)) column.type = "real";
        continue;
      }
      if (!fitsType(column.type, value)) {
        return { refusal: bad(`the value of \`${name}\` is not of type ${column.type}`) };
      }
    }
    return { fields: raw };
  }

  function insert(
    table: TableState,
    fields: Record<string, unknown>,
    submitter: string,
    key: string | null,
  ): Row {
    const now = ctx.now();
    const row: Row = {
      ...fields,
      id: ctx.uuid(),
      _submitter_user_id: submitter,
      _created_at_ms: now,
      _updated_at_ms: now,
      _version: 1,
      _key: key,
    };
    table.records.push(row);
    return row;
  }

  function createRecord(app: AppState, table: TableState, body: unknown): MockReply {
    const reach = reachOf(table, "records/create");
    if (reach === null) return notFound();
    const shaped = bodyOf(body, ["fields", "key"]);
    if ("refusal" in shaped) return shaped.refusal;
    const key = shaped.body.key;
    if (key !== undefined && (typeof key !== "string" || !RECORD_KEY.test(key))) {
      return bad("key must be 1 to 200 characters from A-Z a-z 0-9 _ - . : @ / +");
    }
    if (key !== undefined && !isOwner()) return bad("key is not allowed for a signed-out visitor");
    const parsed = fieldsOf(table, shaped.body.fields);
    if ("refusal" in parsed) return parsed.refusal;
    const submitter = callerId() ?? NIL_SUBMITTER_ID;
    if (key !== undefined) {
      const holder = table.records.find((r) => r._key === key && r._submitter_user_id === submitter);
      if (holder) {
        return {
          status: 409,
          body: { ok: false, code: "key_exists", reason: "this submitter already holds a row under this key", id: holder.id },
        };
      }
    }
    const attached = attach(app, table, parsed.fields);
    if ("refusal" in attached) return attached.refusal;
    const now = ctx.now();
    const candidate: Row = {
      ...attached.fields,
      id: "",
      _submitter_user_id: submitter,
      _created_at_ms: now,
      _updated_at_ms: now,
      _version: 1,
      _key: key ?? null,
    };
    // The new row must satisfy a policy's rows, or nothing is created.
    if (!reaches(reach, table, candidate)) return notFound();
    attached.commit();
    const row = insert(table, attached.fields, submitter, key ?? null);
    save();
    return ctx.ok({ ok: true, record: recordPayload(table, row, undefined) });
  }

  function listRecords(table: TableState, body: unknown): MockReply {
    const reach = reachOf(table, "records/list");
    if (reach === null) return notFound();
    const shaped = bodyOf(body, ["where", "sort", "limit", "cursor", "count", "file_urls"]);
    if ("refusal" in shaped) return shaped.refusal;
    const input = shaped.body;
    for (const flag of ["count", "file_urls"]) {
      if (input[flag] !== undefined && typeof input[flag] !== "boolean") return bad(`${flag} must be true or false`);
    }
    let where: ConditionExpr | null = null;
    if (input.where !== undefined) {
      if (typeof input.where !== "string") return bad("where must be a condition, as text");
      const parsed = parseCondition(input.where, scopeOf(table, false, isOwner()));
      if ("reason" in parsed) return bad(parsed.reason);
      where = parsed.condition;
    }
    let by = CREATED_AT;
    let dir = "desc";
    if (input.sort !== undefined) {
      const sort = input.sort;
      if (
        !isObject(sort) ||
        typeof sort.by !== "string" ||
        (sort.dir !== "asc" && sort.dir !== "desc") ||
        Object.keys(sort).length !== 2
      ) {
        return bad('sort is {"by": "<name>", "dir": "asc" | "desc"}, both required');
      }
      const column = table.columns.find((c) => c.name === sort.by);
      const sortable = sort.by === CREATED_AT || sort.by === UPDATED_AT || (column && INDEXABLE.includes(column.type));
      if (!sortable) return bad(`\`${sort.by}\` cannot be sorted on`);
      by = sort.by;
      dir = sort.dir;
    }
    const matching = table.records.filter(
      (row) =>
        reaches(reach, table, row) && conditionHolds(where, (name) => readField(table, row, name), null),
    );
    if (input.count === true) return ctx.ok({ ok: true, count: matching.length });

    const limit = limitOf(input);
    if (limit === null) return bad("limit must be between 1 and 100");
    const sign = dir === "asc" ? 1 : -1;
    const sorted = [...matching].sort(
      (a, b) =>
        sign * (compareSortValues(readField(table, a, by), readField(table, b, by)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    );
    // A cursor continues only the list that issued it.
    const binding = { table: table.name, caller: callerTag(), where: input.where ?? null, by, dir };
    let start = 0;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      if (
        !cursor ||
        typeof cursor.after !== "string" ||
        JSON.stringify(cursor.binding) !== JSON.stringify(binding)
      ) {
        return bad("the cursor is not one this list returned: same caller, table, where and sort only");
      }
      const index = sorted.findIndex((row) => row.id === cursor.after);
      start = index < 0 ? sorted.length : index + 1;
    }
    const page = sorted.slice(start, start + limit);
    const last = page[page.length - 1];
    const more = start + limit < sorted.length && last !== undefined;
    const downloads = input.file_urls === true ? reachOf(table, "files/download") : undefined;
    return ctx.ok({
      ok: true,
      records: page.map((row) => recordPayload(table, row, downloads)),
      next_cursor: more ? encodeCursor({ binding, after: last.id }) : null,
    });
  }

  function getRecord(table: TableState, recordId: string, body: unknown): MockReply {
    const reach = reachOf(table, "records/get");
    if (reach === null) return notFound();
    const shaped = bodyOf(body, ["file_urls"]);
    if ("refusal" in shaped) return shaped.refusal;
    const fileUrlsAsked = shaped.body.file_urls;
    if (fileUrlsAsked !== undefined && typeof fileUrlsAsked !== "boolean") return bad("file_urls must be true or false");
    const row = table.records.find((r) => r.id === recordId);
    if (!row || !reaches(reach, table, row)) return notFound();
    const downloads = fileUrlsAsked === true ? reachOf(table, "files/download") : undefined;
    return ctx.ok({ ok: true, record: recordPayload(table, row, downloads) });
  }

  function versionOf(raw: unknown): { version: number | undefined } | { refusal: MockReply } {
    if (raw === undefined) return { version: undefined };
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
      return { refusal: bad("if_version must be an integer of at least 1") };
    }
    return { version: raw };
  }

  function versionConflict(current: number): MockReply {
    return {
      status: 409,
      body: {
        ok: false,
        code: "version_conflict",
        reason: "if_version is not the row's _version",
        current_version: current,
      },
    };
  }

  function updateRecord(app: AppState, table: TableState, recordId: string, body: unknown): MockReply {
    // A signed-out visitor never updates, whatever the policies say.
    if (!isOwner()) return notFound();
    const shaped = bodyOf(body, ["fields", "inc", "if_version", "if"]);
    if ("refusal" in shaped) return shaped.refusal;
    const input = shaped.body;
    const version = versionOf(input.if_version);
    if ("refusal" in version) return version.refusal;
    const parsed = fieldsOf(table, input.fields);
    if ("refusal" in parsed) return parsed.refusal;
    const fields = parsed.fields;
    if (input.inc !== undefined && !isObject(input.inc)) return bad("inc must be an object of {column: number}");
    const inc = (input.inc ?? {}) as Record<string, unknown>;
    if (Object.keys(inc).length > MAX_INC_KEYS) return bad(`inc holds at most ${MAX_INC_KEYS} keys`);
    if (Object.keys(fields).length === 0 && Object.keys(inc).length === 0) {
      return bad("send at least one of `fields` and `inc`");
    }
    const incTypes = new Map<string, DbColumnType>();
    for (const [name, delta] of Object.entries(inc)) {
      if (typeof delta !== "number" || !Number.isFinite(delta)) return bad(`inc \`${name}\` must be a number`);
      if (name in fields) return bad(`the column \`${name}\` is in both fields and inc`);
      let column = table.columns.find((c) => c.name === name);
      if (!column && table.loose && NAME.test(name)) {
        column = { name, type: inferType(delta) };
        table.columns.push(column);
      }
      if (!column || (column.type !== "integer" && column.type !== "real")) {
        return bad(`inc \`${name}\` is not an integer or real column`);
      }
      if (column.type === "integer" && !Number.isInteger(delta)) {
        return bad(`inc \`${name}\` must be a whole number on an integer column`);
      }
      incTypes.set(name, column.type);
    }
    let condition: ConditionExpr | null = null;
    if (input.if !== undefined) {
      if (typeof input.if !== "string") return bad("if must be a condition, as text");
      const read = parseCondition(input.if, scopeOf(table, false, true));
      if ("reason" in read) return bad(read.reason);
      condition = read.condition;
    }

    const row = table.records.find((r) => r.id === recordId);
    if (!row) return notFound();
    const attached = attach(app, table, fields);
    if ("refusal" in attached) return attached.refusal;
    const incremented: Record<string, number> = {};
    for (const [name, type] of incTypes) {
      const start = readField(table, row, name);
      const next = (typeof start === "number" ? start : 0) + (inc[name] as number);
      if (!Number.isFinite(next) || (type === "integer" && (next >= INTEGER_LIMIT || next < -INTEGER_LIMIT))) {
        return bad(`inc \`${name}\` would leave the range of its column's type`);
      }
      incremented[name] = next;
    }
    if (version.version !== undefined && version.version !== row._version) return versionConflict(row._version);
    if (!conditionHolds(condition, (name) => readField(table, row, name), null)) {
      return ctx.refuse(409, "condition_failed", "`if` does not hold on the row; nothing was changed");
    }
    attached.commit(row);
    Object.assign(row, attached.fields, incremented);
    row._version += 1;
    row._updated_at_ms = ctx.now();
    save();
    return ctx.ok({ ok: true, record: recordPayload(table, row, undefined) });
  }

  function deleteRecord(table: TableState, recordId: string, body: unknown): MockReply {
    // A signed-out visitor never deletes, whatever the policies say.
    if (!isOwner()) return notFound();
    const shaped = bodyOf(body, ["if_version"]);
    if ("refusal" in shaped) return shaped.refusal;
    const version = versionOf(shaped.body.if_version);
    if ("refusal" in version) return version.refusal;
    const row = table.records.find((r) => r.id === recordId);
    if (!row) return notFound();
    if (version.version !== undefined && version.version !== row._version) return versionConflict(row._version);
    table.records = table.records.filter((r) => r.id !== recordId);
    dropRowFiles(table, row);
    save();
    return ctx.ok({ ok: true, deleted: recordId });
  }

  // ── Routing ────────────────────────────────────────────────────────────

  function handle(path: string, body: unknown, form: FormData | null): MockReply | null {
    if (path.startsWith(MOCK_UPLOAD_PATH)) {
      return receiveUpload(decodeURIComponent(path.slice(MOCK_UPLOAD_PATH.length)), form);
    }
    const parts = path.split("/").filter((p) => p !== "").map(decodeURIComponent);
    if (parts[0] !== "apps") return null;

    if (parts.length === 2 && parts[1] === "list") {
      if (!isOwner()) return notFound();
      const shaped = bodyOf(body, ["limit", "cursor"]);
      if ("refusal" in shaped) return shaped.refusal;
      // A page always calls through its own app, and through an app the
      // service lists only that app's own database.
      const own = Object.values(state.apps).filter((app) => app.app_id === ctx.appId);
      const listed = namePage(own, shaped.body, "apps", (app) => app.app_id);
      if ("refusal" in listed) return listed.refusal;
      return ctx.ok({ ok: true, apps: listed.page.map(appPayload), next_cursor: listed.next_cursor });
    }

    const appId = parts[1];
    if (appId === undefined || parts.length < 3) return null;
    // A call through an app other than the database's own is the uniform 404.
    if (appId !== ctx.appId) return notFound();

    if (parts.length === 3 && parts[2] === "create") {
      if (!isOwner()) return notFound();
      const existing = state.apps[appId];
      if (existing && !existing.implicit) {
        return ctx.refuse(409, "db_already_exists", "the app already has a database");
      }
      const app = ensureApp();
      delete app.implicit;
      save();
      return ctx.ok({ ok: true, app: appPayload(app) });
    }
    if (parts.length === 3 && parts[2] === "delete") {
      if (!isOwner()) return notFound();
      const shaped = bodyOf(body, ["pile_row_exists"]);
      if ("refusal" in shaped) return shaped.refusal;
      const flag = shaped.body.pile_row_exists;
      if (flag !== undefined && flag !== null && typeof flag !== "boolean") {
        return bad("pile_row_exists must be true or false");
      }
      const app = state.apps[appId];
      if (!app) return notFound();
      for (const table of Object.values(app.tables)) {
        for (const row of table.records) dropRowFiles(table, row);
      }
      delete state.apps[appId];
      save();
      return ctx.ok({ ok: true, app_id: appId });
    }

    if (parts[2] !== "tables") return null;
    if (parts.length === 4 && parts[3] === "create") {
      if (!isOwner()) return notFound();
      return createTable(ensureApp(), body);
    }
    if (parts.length === 4 && parts[3] === "list") {
      if (!isOwner()) return notFound();
      const shaped = bodyOf(body, ["limit", "cursor"]);
      if ("refusal" in shaped) return shaped.refusal;
      const tables = Object.values(ensureApp().tables).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const listed = namePage(tables, shaped.body, "tables", (table) => table.name);
      if ("refusal" in listed) return listed.refusal;
      return ctx.ok({ ok: true, tables: listed.page.map(tablePayload), next_cursor: listed.next_cursor });
    }

    const tableName = parts[3];
    if (tableName === undefined) return null;
    const tail = parts.slice(4);
    if (tail.length === 1 && tail[0] === "update") {
      if (!isOwner()) return notFound();
      const table = state.apps[appId]?.tables[tableName];
      return table ? updateTable(table, body) : notFound();
    }
    const isRecordRoute =
      (tail[0] === "records" && (tail.length === 2 || tail.length === 3)) ||
      (tail[0] === "files" && tail.length === 4 && tail[2] === "upload" && tail[3] === "start");
    if (!isRecordRoute) return null;
    // A first-use table is made only under a name a table could have.
    if (!state.apps[appId]?.tables[tableName] && !NAME.test(tableName)) return notFound();
    const app = ensureApp();
    const table = ensureTable(app, tableName);

    if (tail[0] === "files") return startUpload(app, table, tail[1] as string, body);
    if (tail.length === 2 && tail[1] === "create") return createRecord(app, table, body);
    if (tail.length === 2 && tail[1] === "list") return listRecords(table, body);
    if (tail.length === 3 && tail[2] === "get") return getRecord(table, tail[1] as string, body);
    if (tail.length === 3 && tail[2] === "update") return updateRecord(app, table, tail[1] as string, body);
    if (tail.length === 3 && tail[2] === "delete") return deleteRecord(table, tail[1] as string, body);
    return null;
  }

  /** `seedMock({ tables })`: each named table is made on first use and its
   *  rows are created as the mock user's. */
  function seed(input: MockSeed): void {
    if (!input.tables) return;
    const app = ensureApp();
    for (const [name, rows] of Object.entries(input.tables)) {
      const table = ensureTable(app, name);
      for (const fields of rows) {
        const clean = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "id" && !k.startsWith("_")));
        const parsed = fieldsOf(table, clean);
        if ("fields" in parsed) insert(table, parsed.fields, ctx.user()?.id ?? "mock-user", null);
      }
    }
    save();
  }

  function dispose(): void {
    for (const url of fileUrls.values()) {
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    }
    fileUrls.clear();
    fileBytes.clear();
    uploads.clear();
  }

  return { marker: MARKER, handle: (request) => handle(request.path, request.body, request.form), seed, dispose };
};
