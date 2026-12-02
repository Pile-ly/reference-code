/** Every `code` a call to the simple-db-v3 service can be refused with, as
 *  its manual lists them (`https://simple-db-v3.pilely.app/README.md`,
 *  `## Errors` and each route's own table).
 *
 *  `not_found` is the uniform 404: an unknown id, an app with no database,
 *  a caller the route does not admit, a hidden row and a call through
 *  another app all answer it with the same body, so never infer existence
 *  from it.
 *
 *  The three record-write `409`s are answered only to a caller allowed to
 *  make the write: `key_exists` (a keyed create whose submitter already
 *  holds a row under that key; the thrown `PilelyError` carries that row's
 *  `id`), `version_conflict` (an `ifVersion` that is not the row's
 *  `_version`; the error carries `currentVersion`) and `condition_failed`
 *  (an `if` that does not hold on the row).
 *
 *  `storage_over_quota` (402) is the owner over their storage allowance on
 *  a call that is not a list, a get or a delete; `storage_exceeded` (402)
 *  is the allowance unable to hold an attached file or a new upload. Both
 *  are shown to the owner only; `out_of_traffic_credits` (503) likewise.
 *  `quota_unavailable` (503) means the allowance could not be checked:
 *  retry.
 *
 *  Three codes name the storage node. `node_unavailable` (503): the node
 *  does not answer; retry. `write_busy` (503): the write waited over 5
 *  seconds for the database's one write slot and did not run; retry.
 *  `query_timeout` (500): the call ran over 5 seconds on the node and was
 *  stopped; narrow the query or add an index, the same call again does not
 *  help, so no hook retries it. `no_node` (503) is `apps/{app_id}/create`
 *  alone: no node takes new databases right now.
 *
 *  `challenge_required` and `challenge_failed` (both 403) and
 *  `rate_limited` (429) are root's, not the service's.
 *
 *  `upload_failed` is the one code this package mints itself, never the
 *  service: file storage refused the `PUT` of a file's bytes (the error's
 *  `status` is file storage's own, a file over its size cap included) or
 *  the `PUT` never reached it (a network failure or a CORS refusal,
 *  `status` `0`). No record was written. */
export type SimpleDbV3ErrorCode =
  | "bad_request"
  | "bad_forwarded_identity"
  | "storage_over_quota"
  | "storage_exceeded"
  | "not_found"
  | "db_already_exists"
  | "table_exists"
  | "key_exists"
  | "version_conflict"
  | "condition_failed"
  | "rate_limited"
  | "internal"
  | "out_of_traffic_credits"
  | "no_node"
  | "node_unavailable"
  | "write_busy"
  | "quota_unavailable"
  | "query_timeout"
  | "upload_failed"
  /** 403 — root's challenge check: a challenge policy the app's owner set
   *  on this route matches the call, and it carried no `challenge`. Nothing
   *  reached the service. */
  | "challenge_required"
  /** 403 — root's challenge check refused the `challenge` sent: malformed,
   *  wrong, expired, started through another app, or already used. Get and
   *  solve a new one (`@pilely/simple-limiter`) and send the call again. */
  | "challenge_failed";

/**
 * The fields the service sets on every record. `_submitter_user_id` is who
 * created the row: the person's id, the app's id for the app's backend,
 * `NIL_SUBMITTER_ID` for a signed-out visitor. It is never shown to a
 * signed-out visitor, so a page that renders it finds it `undefined` for
 * exactly its signed-out readers.
 *
 * `_version` is `1` at create and one more at every update; send it back as
 * `ifVersion` to change only what nobody else changed. `_key` is the `key`
 * of a create-if-absent, or `null`.
 */
export interface DbRecord {
  id: string;
  _submitter_user_id?: string;
  _created_at_ms: number;
  _updated_at_ms: number;
  _version: number;
  _key: string | null;
}

/** The column types of a table. `integer` is a 64-bit whole number; `json`
 *  holds any JSON value; `file` holds one file per record (`DbFile`). */
export type DbColumnType = "text" | "integer" | "real" | "boolean" | "json" | "file";

/**
 * A `file` field as a read answers it, or `null` when the field holds no
 * file. Declare a file column in a record type as `DbFile | null`.
 * `size_bytes` is what file storage received. `url` is present only on a
 * read made with `fileUrls: true`, on a row the caller may download from: a
 * signed download link valid 5 to 10 minutes, never worth storing.
 */
export interface DbFile {
  file_id: string;
  content_type: string;
  size_bytes: number;
  url?: string;
}

/** The answer of `files/{column}/upload/start`: where to `PUT` one file's
 *  bytes, and the ticket that attaches them to a record. */
export interface DbUploadTicket {
  /** Sent as `{ upload: upload_id }` in the file field of a record write.
   *  Works once, only for its caller, table and column. */
  upload_id: string;
  /** A signed `PUT` link to file storage, valid 5 minutes. */
  upload_url: string;
  /** Epoch milliseconds: the end of `upload_url`'s validity. */
  expires_at: number;
}

/** One column of a table. `default` is what a row that never wrote the
 *  column reads; it must match `type`, and a `file` column has none. */
export interface DbColumn {
  name: string;
  type: DbColumnType;
  default?: unknown;
}

/** The `_submitter_user_id` of every row a signed-out visitor creates. */
export const NIL_SUBMITTER_ID = "00000000-0000-0000-0000-000000000000";

/** In a policy's `rows` condition, the caller's id on each call:
 *  `` `_submitter_user_id = ${CALLER_ID}` `` is "only the rows I created".
 *  Allowed only in `rows`; in `where` and `if` it is `400 bad_request`. A
 *  signed-out visitor has no id: a comparison naming it never holds for
 *  them, and neither does its negation. */
export const CALLER_ID = ":caller_id";

/** The seven record and file APIs that carry policies, in the order the
 *  service's manual lists them. */
export const DB_POLICY_KEYS = [
  "records/list",
  "records/get",
  "records/create",
  "records/update",
  "records/delete",
  "files/upload/start",
  "files/download",
] as const;

/** One of the seven policy keys. What a policy's `rows` decides on each:
 *  `records/list` only matching rows are returned and counted;
 *  `records/get` a row that does not match is the uniform 404;
 *  `records/create` the new row must match; `records/update` the row before
 *  the change and the row after it must both match; `records/delete` only a
 *  matching row may be deleted; `files/upload/start` only `group` decides
 *  (there is no row yet; `rows` must still be sent); `files/download` the
 *  record holding the file must match for `fileUrls: true` to add its
 *  `url`. */
export type DbPolicyKey = (typeof DB_POLICY_KEYS)[number];

/**
 * A condition: a filter written SQLite style, as text, for example
 * `"status = 'open' AND price >= 10"` or
 * `"title LIKE '%cat%' OR tag IN ('a', 'b')"`. It is used in three places:
 * `where` of a list, `rows` of a policy and `if` of an update. It is not
 * SQL sent to a database: the service reads it, accepts only its own small
 * grammar (comparisons, `IN`, `BETWEEN`, `LIKE`, `IS NULL`, `AND` / `OR` /
 * `NOT`, brackets, the functions `lower`, `upper`, `length`, `abs`) and
 * binds every value. Anything else is `400 bad_request`. `""` in a policy's
 * `rows` means every row.
 *
 * Text values go in single quotes, with `''` for a quote inside. A value
 * that comes from a user is never pasted in raw: write it with
 * `conditionText()`.
 */
export type DbCondition = string;

/** One policy: who may call (`group`, an active `simple_group` group the
 *  owner owns, or one of the two platform-wide groups, whose ids
 *  `@pilely/simple-group` answers) and which rows the call reaches
 *  (`rows`). Both are required. */
export interface DbPolicy {
  group: string;
  rows: DbCondition;
}

/** A table's policies: for each API key a non-empty list, a caller admitted
 *  when ANY one policy matches (they are in its group and the row satisfies
 *  its `rows`). A key left out is an owner-only API; `{}` an owner-only
 *  table. */
export type DbPolicies = Partial<Record<DbPolicyKey, DbPolicy[]>>;

/** The table object every table route answers. `deny_group` is `null` or an
 *  active group the owner owns, whose members may not create, update,
 *  delete or upload whatever the policies say. `indexes` names the indexed
 *  columns, 0 to 10; an index only makes a large table faster to sort and
 *  filter, it is never required. */
export interface DbTable {
  name: string;
  columns: DbColumn[];
  policies: DbPolicies;
  deny_group: string | null;
  indexes: string[];
  created_at_ms: number;
}

/** One app's database, as `apps/list` and `apps/{app_id}/create` answer
 *  it. */
export interface DbApp {
  app_id: string;
  owner_handle: string;
  created_time_stamp: number;
}

export type DbSortDir = "asc" | "desc";

/** The order of a list: any column of type `text`, `integer`, `real` or
 *  `boolean`, or `_created_at_ms` / `_updated_at_ms`, ascending or
 *  descending. Rows with the same value are ordered by `id`; rows whose
 *  value is `null` come first ascending and last descending. Left out, a
 *  list is `_created_at_ms` descending: newest first. */
export interface DbSort {
  by: string;
  dir: DbSortDir;
}

/** One page of `records/list`. `next_cursor` is `null` when no more rows
 *  exist; a page always holds `limit` rows unless fewer are left. */
export interface DbListPage<T> {
  records: T[];
  next_cursor: string | null;
}

/** One page of `tables/list`, in name order. `nextCursor` is `null` on the
 *  last page; a page may hold fewer tables than `limit` before that. */
export interface DbTablesPage {
  tables: DbTable[];
  nextCursor: string | null;
}

/** One page of `apps/list`, newest database first. `nextCursor` is `null`
 *  on the last page. */
export interface DbAppsPage {
  apps: DbApp[];
  nextCursor: string | null;
}

/** `value` as a text literal of a condition: wrapped in single quotes, each
 *  `'` inside doubled. Use it for every text value that is not a constant
 *  of your own code: `` `author = ${conditionText(name)}` ``. */
export function conditionText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
