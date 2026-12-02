// The simple-db-v3 service's 12 POST routes, one function each. This is the
// internal layer the hooks in hooks.ts call; the package exports the hooks,
// not these. Record writes nest their columns under `fields`; reads answer
// flat records. A `File` or `Blob` passed as a field value of a record
// write is uploaded first (`upload/start`, then the `PUT` straight to file
// storage) and sent as the `{ upload }` ticket that attaches it. Every
// function takes `{ challenge }` — a bot-check answer, or a function asked
// once per request — and every request it sends to the service carries it.

import { appId, call, collectPages, isMockMode, PilelyError, registerMockService } from "@pilely/core";
import type { ChallengeOption } from "@pilely/core";

import { createSimpleDbV3Fake, MOCK_UPLOAD_PATH } from "./mock.js";
import type {
  DbApp,
  DbAppsPage,
  DbColumn,
  DbCondition,
  DbListPage,
  DbPolicies,
  DbRecord,
  DbSort,
  DbTable,
  DbTablesPage,
  DbUploadTicket,
} from "./types.js";

// Importing this package (its hooks import this module) is all an app does
// to get its fake in mock mode. Dead code in a build without
// `VITE_PILELY_MOCK=1`, fake included.
if (isMockMode()) {
  registerMockService("simple-db-v3", createSimpleDbV3Fake);
}

/**
 * Every route but `apps/list` needs an app id in its path. `@pilely/core`'s
 * `appId()` can return `null` (no tag, `ready()` not yet resolved) — a
 * `null` interpolated into a path template would silently become the
 * literal string `"null"`. Fail loudly instead.
 */
function requireAppId(): string {
  const id = appId();
  if (!id) {
    throw new Error(
      'pilely client not loaded, <meta name="pilely-app"> missing, and no token pile_id claim available yet — call after ready()',
    );
  }
  return id;
}

/** `deleteApp`'s only option. Omit it entirely for the ordinary owner case —
 *  `@pilely/core` sends `{}`, which the service reads as the default. */
export interface DeleteAppOptions extends ChallengeOption {
  /** Defaults to `true` on the service. `false` only during an account
   *  deletion, when the app is already unregistered. */
  pile_row_exists?: boolean;
}

/** `tables/create`'s body. */
export interface CreateTableBody {
  /** A name matching `^[a-z][a-z0-9_]{0,63}$` no other table of the app
   *  uses. */
  table: string;
  /** At least one. A column may not be named `id` or start with `_`. */
  columns: DbColumn[];
  /** For each record and file API a non-empty list of `{ group, rows }`.
   *  Omitted (or `{}`), every API is owner-only; a key left out is an
   *  owner-only API. Each `rows` is checked against `columns`. */
  policies?: DbPolicies;
  /** An active group the owner owns whose members may not create, update,
   *  delete or upload; `null` or omitted is no group. */
  deny_group?: string | null;
  /** 0 to 10 names, none repeated: columns of type `text`, `integer`,
   *  `real` or `boolean`, or `_created_at_ms` / `_updated_at_ms`. Omitted
   *  means none. */
  indexes?: string[];
}

/** `tables/{table}/update`'s body. Every field is optional and at least one
 *  must be sent. A field that is sent replaces that setting whole, except
 *  `add_columns`, which only adds. All parts of one call succeed or none
 *  does. */
export interface UpdateTableBody {
  /** At least one column, each name new to the table. Existing rows read
   *  the new column as its `default`, else `null`. */
  add_columns?: DbColumn[];
  /** The whole new policies; `{}` makes every API owner-only. Checked
   *  against the columns after `add_columns`. */
  policies?: DbPolicies;
  /** The new deny group; `null` removes it. */
  deny_group?: string | null;
  /** The whole new list of indexes. Indexes not in it are dropped, new ones
   *  are built inside the call. */
  indexes?: string[];
}

/** The body of `apps/list` and `tables/list`. Omit it (or send `{}`) for
 *  the first page. */
export interface ListPageBody {
  /** 1 to 100; the service defaults to 50. */
  limit?: number;
  /** The previous page's `nextCursor`, unchanged. */
  cursor?: string;
}

/** `records/list`'s body for a page of rows. */
export interface ListRecordsBody {
  /** Which rows: a condition. Left out, every row the caller may see. */
  where?: DbCondition;
  /** Left out, `_created_at_ms` descending (newest first). */
  sort?: DbSort;
  /** 1 to 100; the service defaults to 50. */
  limit?: number;
  /** The previous page's `next_cursor`. Valid only for the same caller,
   *  table, `where` and `sort`. */
  cursor?: string;
  /** `true` adds `url`, a download link valid 5 to 10 minutes, to each
   *  file field the caller may download. */
  file_urls?: boolean;
}

/** `listAllRecords`' options. */
export interface ListAllRecordsOptions extends ChallengeOption {
  where?: DbCondition;
  sort?: DbSort;
  /** `true` adds a download `url` to each file field the caller may
   *  download. */
  fileUrls?: boolean;
}

/** `countRecords`' options: which rows to count. */
export interface CountRecordsOptions extends ChallengeOption {
  where?: DbCondition;
}

/** `createRecord`'s options. Omitted, the create always inserts a new row. */
export interface CreateRecordOptions extends ChallengeOption {
  /** Create-if-absent: 1 to 200 characters from `A-Z a-z 0-9 _ - . : @ / +`.
   *  When the submitter already holds a row under this key in this table,
   *  nothing is created and the call throws `PilelyError` `409 key_exists`
   *  carrying that row's `id`. Each submitter has their own key space. Not
   *  allowed for a signed-out visitor (`400`). */
  key?: string;
}

/** `getRecord`'s options. */
export interface GetRecordOptions extends ChallengeOption {
  /** `true` adds `url`, a download link valid 5 to 10 minutes, to each
   *  file field the caller may download. */
  fileUrls?: boolean;
}

/** `updateRecord`'s options: counters and conditions, applied in one step
 *  with the `fields` change. No other write can come between the check and
 *  the change. */
export interface UpdateRecordOptions extends ChallengeOption {
  /** `{ column: number }`, up to 64 keys: adds the number to an `integer`
   *  or `real` column (a `null` column counts as 0; an `integer` column
   *  takes a whole number). A column may not be in both `fields` and
   *  `inc`. */
  inc?: Record<string, number>;
  /** Change only if the row's `_version` equals it, else the call throws
   *  `409 version_conflict` carrying `currentVersion`. */
  ifVersion?: number;
  /** Change only if this condition holds on the row as it is now, else
   *  `409 condition_failed`. */
  if?: DbCondition;
}

/** `deleteRecord`'s options. Omitted, the delete is unconditional. */
export interface DeleteRecordOptions extends ChallengeOption {
  /** Delete only if the row's `_version` equals it, else the call throws
   *  `409 version_conflict` carrying `currentVersion` and the row is kept. */
  ifVersion?: number;
}

// ── The database ──────────────────────────────────────────────────────────

/** One page of the caller's databases, newest first. A page always calls
 *  through its own app, and through an app the list holds only that app's
 *  database, and only if the caller owns it: `apps: []` otherwise. */
export async function listApps(body: ListPageBody = {}, { challenge }: ChallengeOption = {}): Promise<DbAppsPage> {
  const json = await call<{ apps: DbApp[]; next_cursor: string | null }>({
    service: "simple-db-v3",
    path: "/apps/list",
    body,
    challenge,
  });
  return { apps: json.apps, nextCursor: json.next_cursor ?? null };
}

/** Creates the app's database. Calling again after a create that failed
 *  halfway finishes it; on a database that exists it is `409
 *  db_already_exists`. */
export async function createApp({ challenge }: ChallengeOption = {}): Promise<DbApp> {
  const json = await call<{ app: DbApp }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/create`,
    challenge,
  });
  return json.app;
}

/** Deletes the app's database: every table, every record and every file.
 *  There is no undo. Answers the app id. A second delete answers the same
 *  until the storage node has finished removing the database (a few
 *  minutes), then the uniform 404; during those minutes `createApp()` is
 *  `503 node_unavailable`. */
export async function deleteApp(options: DeleteAppOptions = {}): Promise<string> {
  const json = await call<{ app_id: string }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/delete`,
    body: { pile_row_exists: options.pile_row_exists },
    challenge: options.challenge,
  });
  return json.app_id;
}

// ── Tables ────────────────────────────────────────────────────────────────

export async function createTable(body: CreateTableBody, { challenge }: ChallengeOption = {}): Promise<DbTable> {
  const json = await call<{ table: DbTable }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/create`,
    body,
    challenge,
  });
  return json.table;
}

/** One page of the app's tables with their definitions, in name order.
 *  Follow `nextCursor` until it is `null` to see every one. */
export async function listTables(body: ListPageBody = {}, { challenge }: ChallengeOption = {}): Promise<DbTablesPage> {
  const json = await call<{ tables: DbTable[]; next_cursor: string | null }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/list`,
    body,
    challenge,
  });
  return { tables: json.tables, nextCursor: json.next_cursor ?? null };
}

/** Changes `table` and answers the whole table object after the change. */
export async function updateTable(
  table: string,
  body: UpdateTableBody,
  { challenge }: ChallengeOption = {},
): Promise<DbTable> {
  const json = await call<{ table: DbTable }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/update`,
    body,
    challenge,
  });
  return json.table;
}

// ── Files ─────────────────────────────────────────────────────────────────

/** The media type sent for a `File` / `Blob` that declares none. */
const FALLBACK_CONTENT_TYPE = "application/octet-stream";

/** Whether a field value is a browser `File` or `Blob` to upload. */
export function isFileValue(value: unknown): value is Blob {
  return typeof Blob !== "undefined" && value instanceof Blob;
}

function contentTypeOf(file: Blob): string {
  return file.type !== "" ? file.type : FALLBACK_CONTENT_TYPE;
}

/** `upload/start` for one `file` column: a signed `PUT` link valid 5
 *  minutes and the ticket that attaches what is put there. It touches no
 *  record. */
export async function startUpload(
  table: string,
  column: string,
  contentType: string,
  { challenge }: ChallengeOption = {},
): Promise<DbUploadTicket> {
  const json = await call<DbUploadTicket>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/files/${column}/upload/start`,
    body: { content_type: contentType },
    challenge,
  });
  return { upload_id: json.upload_id, upload_url: json.upload_url, expires_at: json.expires_at };
}

/**
 * PUTs `file` to the ticket's link: a plain `fetch`, never `call()`, because
 * the link is on file storage, not a service origin, and must carry no
 * credential at all — it is its own authorization. The `Content-Type` is the
 * one `upload/start` was given. Nothing here checks the file's size: the
 * service has no size limit of its own, and file storage alone refuses a
 * file, in its own answer to this `PUT`. That refusal reaches the caller as
 * `PilelyError` `upload_failed` with file storage's status. In mock mode
 * the bytes go to the fake instead, through the mock runtime, so nothing
 * leaves the page. It carries no challenge: file storage is not behind
 * root.
 */
export async function putUpload(ticket: DbUploadTicket, file: Blob, contentType: string): Promise<void> {
  if (isMockMode()) {
    const form = new FormData();
    form.append("file", file);
    form.append("content_type", contentType);
    await call<{ ok: true }>({ service: "simple-db-v3", path: `${MOCK_UPLOAD_PATH}${ticket.upload_id}`, form });
    return;
  }
  let res: Response;
  try {
    res = await fetch(ticket.upload_url, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: file,
      credentials: "omit",
    });
  } catch (cause) {
    // A network failure or a CORS refusal: fetch rejects with no status.
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new PilelyError(0, "upload_failed", `the file upload did not reach file storage (${detail})`);
  }
  if (!res.ok) {
    throw new PilelyError(res.status, "upload_failed", `file storage refused the file upload (${res.status})`);
  }
}

/** Uploads one file into `column` and answers the field value that attaches
 *  it: `{ upload: <upload_id> }`. `challenge` rides the `upload/start`. */
async function uploadInto(
  table: string,
  column: string,
  file: Blob,
  request: ChallengeOption,
): Promise<{ upload: string }> {
  const contentType = contentTypeOf(file);
  const ticket = await startUpload(table, column, contentType, request);
  await putUpload(ticket, file, contentType);
  return { upload: ticket.upload_id };
}

/** `fields` with every `File` / `Blob` value uploaded and replaced by the
 *  ticket that attaches it; every other value, `null` included, untouched. */
async function withUploads(
  table: string,
  fields: Record<string, unknown>,
  request: ChallengeOption,
): Promise<Record<string, unknown>> {
  const files = Object.entries(fields).filter((entry): entry is [string, Blob] => isFileValue(entry[1]));
  if (files.length === 0) {
    return fields;
  }
  const tickets = await Promise.all(
    files.map(async ([column, file]) => [column, await uploadInto(table, column, file, request)] as const),
  );
  return { ...fields, ...Object.fromEntries(tickets) };
}

// ── Records ───────────────────────────────────────────────────────────────

/** Inserts one record. `fields` is always sent, even empty (a row of
 *  defaults); `key` only when given. A `File` / `Blob` value is uploaded
 *  first and attached by the create; `null` leaves the field empty.
 *  `challenge` rides each file's `upload/start` and the create. */
export async function createRecord<T extends DbRecord>(
  table: string,
  fields: Record<string, unknown>,
  options: CreateRecordOptions = {},
): Promise<T> {
  const { key, challenge } = options;
  const sent = await withUploads(table, fields, { challenge });
  const json = await call<{ record: T }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/records/create`,
    body: { fields: sent, ...(key !== undefined ? { key } : {}) },
    challenge,
  });
  return json.record;
}

/** One page of records: at most `limit` rows (1 to 100; an omitted `limit`
 *  gets 50). Use `listAllRecords` to walk to the end. */
export async function listRecords<T extends DbRecord>(
  table: string,
  body: ListRecordsBody = {},
  { challenge }: ChallengeOption = {},
): Promise<DbListPage<T>> {
  const json = await call<{ records: T[]; next_cursor: string | null }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/records/list`,
    body,
    challenge,
  });
  return { records: json.records, next_cursor: json.next_cursor ?? null };
}

/** Walks `records/list` to the end, always asking for the service's largest
 *  page (100). `challenge` rides every page's request. */
export async function listAllRecords<T extends DbRecord>(
  table: string,
  options: ListAllRecordsOptions = {},
): Promise<T[]> {
  const { where, sort, fileUrls, challenge } = options;
  return collectPages<T, string>(async (cursor) => {
    const page = await listRecords<T>(
      table,
      {
        limit: 100,
        ...(where !== undefined ? { where } : {}),
        ...(sort ? { sort } : {}),
        ...(fileUrls ? { file_urls: true } : {}),
        ...(cursor ? { cursor } : {}),
      },
      { challenge },
    );
    return { rows: page.records, nextCursor: page.next_cursor };
  });
}

/** The number of rows `where` holds on, among those the caller may see:
 *  `records/list` with `count: true`, answered in one call. */
export async function countRecords(table: string, options: CountRecordsOptions = {}): Promise<number> {
  const { where, challenge } = options;
  const json = await call<{ count: number }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/records/list`,
    body: { ...(where !== undefined ? { where } : {}), count: true },
    challenge,
  });
  return json.count;
}

/** Reads one record. Without `fileUrls`, `@pilely/core` sends `{}`. */
export async function getRecord<T extends DbRecord>(
  table: string,
  recordId: string,
  options: GetRecordOptions = {},
): Promise<T> {
  const { fileUrls, challenge } = options;
  const json = await call<{ record: T }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/records/${recordId}/get`,
    ...(fileUrls ? { body: { file_urls: true } } : {}),
    challenge,
  });
  return json.record;
}

/** Changes one record and answers the row after the change. `fields` is
 *  always sent; it may be `{}` when `inc` changes a column (the service
 *  wants a change in at least one of the two). Each option is sent only
 *  when given. A `File` / `Blob` value is uploaded first and replaces the
 *  field's file; `null` removes it. `challenge` rides each file's
 *  `upload/start` and the update. */
export async function updateRecord<T extends DbRecord>(
  table: string,
  recordId: string,
  fields: Record<string, unknown>,
  options: UpdateRecordOptions = {},
): Promise<T> {
  const { inc, ifVersion, if: condition, challenge } = options;
  const sent = await withUploads(table, fields, { challenge });
  const json = await call<{ record: T }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/records/${recordId}/update`,
    body: {
      fields: sent,
      ...(inc !== undefined ? { inc } : {}),
      ...(ifVersion !== undefined ? { if_version: ifVersion } : {}),
      ...(condition !== undefined ? { if: condition } : {}),
    },
    challenge,
  });
  return json.record;
}

/** Deletes one record and the files it holds; answers its id. Without
 *  options `@pilely/core` sends `{}`, the unconditional delete. */
export async function deleteRecord(
  table: string,
  recordId: string,
  options: DeleteRecordOptions = {},
): Promise<string> {
  const { ifVersion, challenge } = options;
  const json = await call<{ deleted: string }>({
    service: "simple-db-v3",
    path: `/apps/${requireAppId()}/tables/${table}/records/${recordId}/delete`,
    ...(ifVersion !== undefined ? { body: { if_version: ifVersion } } : {}),
    challenge,
  });
  return json.deleted;
}
