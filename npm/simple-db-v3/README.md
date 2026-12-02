# `@pilely/simple-db-v3`

React hooks for the `simple-db-v3` service: a hosted database per app, on SQLite, with tables, records, access policies and file columns. A query hook for every read, a mutation hook for every write, and a `File` passed as a file field's value is uploaded in the same call. Render them inside `@pilely/core`'s `<PilelyProvider>`.

The service's own manual is `https://simple-db-v3.pilely.app/README.md`. This package wraps its 12 routes and nothing else.

`simple-db-v3` is a different service from `simple_db` (`@pilely/simple-db`), on a different host, with its own databases: a table made through one does not exist in the other. The differences that show in code:

| | `@pilely/simple-db` | `@pilely/simple-db-v3` |
| --- | --- | --- |
| A filter (`where`, a policy's `rows`, `if`) | an object of operators | a condition, as text: `"done = FALSE AND position >= 10"` |
| Changing a table | one hook per setting | one hook, `useUpdateTable` |
| Ordering a list | only by a declared sort | by any sortable column; an index is optional and only makes it faster |
| A record write | optimistic | shown once the service answered |
| A download link | `useFileUrl`, or `fileUrls` | `fileUrls` only |
| A file's size | 2 GB, checked here first | no limit in the service or here; file storage alone refuses a file |

## Hooks

| Hook | Wraps | Kind |
| --- | --- | --- |
| `useRecords<T>(table, { where?, sort?, limit?, fileUrls? })` | `records/list`, paged | infinite query; `data` is the flattened `T[]`, plus `hasNextPage` / `fetchNextPage` |
| `useRecordCount(table, { where? })` | `records/list` with `count: true` | query; `data` is the number of matching records, from one call |
| `useRecord<T>(table, id, { fileUrls? })` | `records/{record_id}/get` | query |
| `useCreateRecord<T>(table, { key? })` | `files/{column}/upload/start` and the `PUT` to file storage for each `File` field, then `records/create` | mutation, the record's fields |
| `useUpdateRecord<T>(table)` | the same uploads, then `records/{record_id}/update` | mutation, `{ id, patch, inc?, ifVersion?, if? }` |
| `useDeleteRecord(table)` | `records/{record_id}/delete` | mutation, `id` or `{ id, ifVersion? }`; `data` is the deleted id |
| `useTables({ limit?, cursor? })` | `tables/list`, paged | query; `data` is one page, `{ tables, nextCursor }`; owner-only |
| `useCreateTable()` | `tables/create` | mutation, `{ table, columns, policies?, deny_group?, indexes? }`; owner-only |
| `useUpdateTable()` | `tables/{table}/update` | mutation, `{ table, add_columns?, policies?, deny_group?, indexes? }`; `data` is the whole table after the change; owner-only |
| `useDbApps({ limit?, cursor? })` | `apps/list` | query; `data` is `{ apps, nextCursor }`: this app's own database, or none |
| `useCreateDbApp()` | `apps/{app_id}/create` | mutation, no variables; owner-only |
| `useDeleteDbApp()` | `apps/{app_id}/delete` | mutation, optional `{ pile_row_exists }`; owner-only |

`T` is the record type and extends `DbRecord`. An `undefined` id disables `useRecord`, so a dependent read needs no conditional hook call. Rows come back flat (`todo.title`); writes take the columns as a plain object.

The table and database hooks are owner-only on the service: they are for the app's own admin screens. Creating a database and its tables is a setup step, never something a visitor's page load does. There is no route that drops a table, or drops, renames or retypes a column: choose names and types with that in mind.

### Bot checks: `{ challenge }`

The app's owner can put a **challenge policy** on any route here (`https://simple-limiter.pilely.app/README.md`), typically `records/create` on a table signed-out visitors write to. Root then refuses every matching call that carries no solved bot check with `403 challenge_required`, before the service sees it. Every hook takes a `challenge` option for that, in its options object or as its last argument where it has none (`useCreateTable({ challenge })`, `useTables(params, { challenge })`):

```tsx
import { getChallenge, solveChallenge } from "@pilely/simple-limiter";

const signUp = useCreateRecord<Signup>("signups", {
  challenge: async () => solveChallenge(await getChallenge()),
});
await signUp.mutateAsync({ email }); // gets, solves and sends a fresh answer
```

- **A string, or a function answering one.** A function (it may be async, and may answer `undefined`) is asked once for each request the hook sends, so every request can carry a fresh answer. `undefined` sends no header.
- **Every request the hook sends carries it** as the `X-Pilely-Challenge` header: each page of a list, and for a write with a `File` field each file's `upload/start` and then the write. The `PUT` to file storage never carries it.
- **One answer works for one call**, within 5 minutes of `getChallenge()`. Give a function to a hook that writes more than once or a read that refetches.
- **A refusal is a `PilelyError`** like any other: `403 challenge_required` or `403 challenge_failed`. A 4xx is never retried, so an answer is never re-sent.

The owner can also set a rate limit on a route here; a call over it is `429 rate_limited`, answered by root.

## Conditions

A condition is a filter written SQLite style, as text. It is used in three places: `where` of `useRecords` / `useRecordCount`, `rows` of a policy, and `if` of `useUpdateRecord`.

```ts
"status = 'open' AND price >= 10"
"title LIKE '%cat%' OR tag IN ('a', 'b')"
"photo IS NOT NULL"
```

It is not SQL sent to a database: the service reads it, accepts only the parts below, and binds every value. Anything else is `400 bad_request`.

| Allowed | Not allowed |
| --- | --- |
| the table's columns, plus `_created_at_ms`, `_updated_at_ms` and `_submitter_user_id` | other tables, `SELECT`, any other field (`id`, `_version`, `_key`) |
| values: text in single quotes (`''` for a quote inside), numbers, `TRUE` / `FALSE`; `NULL` only after `IS` / `IS NOT`; `:caller_id` in a policy's `rows` | functions, except `lower`, `upper`, `length`, `abs` |
| `=` `!=` `<` `<=` `>` `>=`, `IN (...)`, `BETWEEN ... AND ...`, `LIKE`, `IS NULL` / `IS NOT NULL`; `IN`, `BETWEEN` and `LIKE` also with `NOT` | more than one statement, `;`, comments, `<>`, `==`, arithmetic, double-quoted names |
| `AND`, `OR`, `NOT`, brackets | comparing a `json` or `file` column: they take only `IS NULL` / `IS NOT NULL` |

- A value must be of the column's type; an `integer` column takes no fractional number; a `boolean` column takes only `=`, `!=` and `IN`.
- Text compares in byte order, case-sensitive. `LIKE` follows SQLite: `%` any text, `_` one character, case-insensitive for ASCII letters.
- At most 4,000 characters and 100 comparisons; `IN (...)` 1 to 100 values; brackets and `NOT` nested 64 deep.
- A signed-out visitor may not name `_submitter_user_id` in `where`.

**Never paste a user's text into a condition raw.** `conditionText(value)` writes it as a text value, quotes doubled:

```ts
import { conditionText } from "@pilely/simple-db-v3";

const { data } = useRecords<Todo>("todos", { where: `title LIKE ${conditionText(`%${search}%`)}` });
```

A condition cannot run anything but a filter even when it is built wrongly (the service refuses it), but an unquoted value can change which rows the filter matches.

## Who can read and change rows

A table's access for callers other than the owner is its `policies` plus its `deny_group`, set with `useCreateTable` and `useUpdateTable` and shown on every table object.

- `policies` maps each of the seven record and file APIs (`DB_POLICY_KEYS`: `records/list`, `records/get`, `records/create`, `records/update`, `records/delete`, `files/upload/start`, `files/download`) to a non-empty list of `{ group, rows }`, both required. A caller is admitted to an API when ANY policy of its key matches: they are in `group` and the row satisfies `rows`.
- A key left out makes that API owner-only. A table with no policies is owner-only.
- `group` is an active `simple_group` group the owner owns, or one of the two platform-wide groups: the anonymous group (every signed-out visitor) and the authenticated group (every signed-in person). Get their ids from `@pilely/simple-group`'s `anonymousGroupId()` and `authenticatedGroupId()`.
- `rows` is a condition; `""` means every row. `CALLER_ID` (`":caller_id"`) stands for the caller's id, so `` `_submitter_user_id = ${CALLER_ID}` `` is "only the rows I created". A signed-out visitor has no id: a comparison naming it never holds for them, and neither does its negation.
- `deny_group` is an active group the owner owns, never a platform-wide group, or `null`. Its members may not create, update, delete or upload, whatever the policies say.
- A signed-out visitor can never update or delete, and cannot send `key`. The owner may always do everything.

What `rows` decides on each API: `records/list` only matching rows are returned and counted; `records/get` a row that does not match is the uniform 404; `records/create` the new row must match; `records/update` the row before the change and the row after it must both match; `records/delete` only a matching row may be deleted; `files/upload/start` only the group decides (`rows` must still be sent); `files/download` the record must match for `fileUrls: true` to add its `url`.

```tsx
const createTable = useCreateTable();
const authenticated = await authenticatedGroupId();

await createTable.mutateAsync({
  table: "todos",
  columns: [
    { name: "title", type: "text" },
    { name: "done", type: "boolean", default: false },
    { name: "position", type: "integer" },
    { name: "photo", type: "file" },
  ],
  policies: {
    "records/list": [{ group: authenticated, rows: "" }],
    "records/create": [{ group: authenticated, rows: "" }],
    "records/update": [{ group: authenticated, rows: `_submitter_user_id = ${CALLER_ID}` }],
  },
  indexes: ["position"],
});
```

A change of policies or deny group applies from the next request, to rows stored earlier too; `useUpdateTable` refreshes every read of the table.

## Tables

A column is `{ name, type, default? }`. Names match `^[a-z][a-z0-9_]{0,63}$`; a column may not be named `id` or start with `_`.

| Column type | Value | Filter and sort |
| --- | --- | --- |
| `text` | string | every comparison, `LIKE`; sortable; indexable |
| `integer` | whole number (64-bit) | every comparison; sortable; indexable |
| `real` | number | every comparison; sortable; indexable |
| `boolean` | `true` / `false` | `=`, `!=`, `IN`; sortable; indexable |
| `json` | any JSON value | only `IS NULL` / `IS NOT NULL`; not sortable |
| `file` | written as a `File` / `Blob` or `null`; read as `DbFile` or `null` | only `IS NULL` / `IS NOT NULL`; not sortable |

`null` is accepted for every column. A `default` must match its type; a `file` column has none.

`useUpdateTable` takes `{ table, add_columns?, policies?, deny_group?, indexes? }`, at least one of the four. A field that is sent replaces that setting whole, except `add_columns`, which only adds: existing rows read a new column as its `default`, else `null`. All parts of one call succeed or none does. `indexes` (0 to 10 names: sortable columns, `_created_at_ms`, `_updated_at_ms`) is never required: a list sorts and filters on any sortable column, and an index only makes a large table faster.

## Records

Every record carries the fields the service sets: `id`, `_submitter_user_id` (never shown to a signed-out visitor; `NIL_SUBMITTER_ID` on a row a signed-out visitor created), `_created_at_ms`, `_updated_at_ms`, `_version` (1 at create, one more at every update) and `_key`. A write can never set them.

- **`useRecords`** reads `where` in `sort` order: `{ by, dir }`, `by` any sortable column or `_created_at_ms` / `_updated_at_ms`. Left out, newest first. Rows with the same value are ordered by `id`; rows whose value is `null` come first ascending and last descending. A page always holds `limit` rows (1 to 100, default 50) unless fewer are left.
- **`useCreateRecord`** with `key` (a fixed string, or a function of the fields) is create-if-absent: when the submitter already holds a row under that key in the table, nothing is created and `error` is `409 key_exists` with that row's `id` in `error.id`. Each submitter has their own key space.
- **`useUpdateRecord`** takes `{ id, patch, inc?, ifVersion?, if? }`. `inc` adds a number to an `integer` or `real` column (a `null` column counts as 0). `ifVersion` changes the row only if its `_version` equals it (`409 version_conflict`, `error.currentVersion`). `if` is a condition that must hold on the row as it is now (`409 condition_failed`): `{ id, patch: { slot_holder: me }, if: "slot_holder IS NULL" }` claims something only one caller may hold. The check and the change are one step.
- **`useDeleteRecord`** deletes the record and the files it holds.

### What each write refreshes

Nothing in the cache changes until the service answers. Then:

| Write | Refreshes |
| --- | --- |
| `useCreateRecord`, `useUpdateRecord`, `useDeleteRecord` on table `T` | every `useRecords`, `useRecordCount` and `useRecord` of `T` |
| `useCreateTable` | `useTables` |
| `useUpdateTable` on table `T` | `useTables`, and every read of `T` |
| `useCreateDbApp` | `useDbApps` |
| `useDeleteDbApp` | every query of this package |

A write never touches a query of another service.

## Files

A `file` column holds one file per record. Pass a browser `File` or `Blob` as the field's value and the write does the three steps itself: `upload/start` (a signed link valid 5 minutes), a `PUT` of the bytes straight to file storage, then the record write that attaches the upload. `null` removes the field's file; replacing or removing it, or deleting the record, deletes the file.

```tsx
interface Photo extends DbRecord {
  caption: string | null;
  image: DbFile | null;
}

const add = useCreateRecord<Photo>("photos");
await add.mutateAsync({ caption: "my cat", image: fileInput.files[0] });

const { data } = useRecords<Photo>("photos", { fileUrls: true });
// data[0].image → { file_id, content_type, size_bytes, url }
```

- **A download link** comes only from a read made with `fileUrls: true`: each file field the caller may download gains `url`, valid 5 to 10 minutes. Never store it; read again. There is no download route.
- **No size limit here or in the service.** This package checks no file size and the service checks none: file storage alone refuses a file, in its own answer to the `PUT`. That refusal reaches you as `PilelyError` with code `upload_failed` and file storage's status in `error.status`; a `PUT` that never arrived (offline, a CORS refusal) is `upload_failed` with status `0`. Either way no record was written.
- **The owner's storage allowance still applies**: a write that attaches a file the allowance cannot hold is `402 storage_exceeded`, shown to the owner only.
- The bytes never pass through the service, and the `PUT` carries no credential.

## Query keys

| Key | Hook |
| --- | --- |
| `["pilely", "simple-db-v3", "records", table, "list", { where, sort, limit, file_urls, count }]` | `useRecords`; `useRecordCount` with `count: true` |
| `["pilely", "simple-db-v3", "records", table, "get", id]` | `useRecord`; with `fileUrls`, one more element, `{ file_urls: true }` |
| `["pilely", "simple-db-v3", "tables", { limit, cursor }]` | `useTables` |
| `["pilely", "simple-db-v3", "apps", { limit, cursor }]` | `useDbApps` |

`["pilely", "simple-db-v3"]` reaches every query of this package and none of `@pilely/simple-db`'s.

## Deleting a database

`useDeleteDbApp()` deletes every table, every record and every file. There is no undo. A second delete answers the same until the storage node has finished removing the database, which takes a few minutes; after that it is the uniform 404, and during those minutes `useCreateDbApp()` is `503 node_unavailable`. Its one option, `pile_row_exists`, defaults to `true` and is `false` only during an account deletion.

## Mock mode

Importing this package in a build made with `VITE_PILELY_MOCK=1` registers an in-browser fake of `simple-db-v3` behind `@pilely/core`'s mock runtime — nothing else to call. The hooks then answer from memory with the JSON the real service returns, persisted to `localStorage`.

**What mock mode supports**

- **All 12 routes**, with the service's request and answer shapes, its `400` on an unknown top-level field, its paging, and the uniform 404 as the service's own body (`404 not_found`).
- **Conditions, in full.** The fake reads `where`, a policy's `rows` and `if` with the service's grammar and holds them on each row in memory: every comparison, `IN`, `BETWEEN`, `LIKE`, `IS NULL`, `AND` / `OR` / `NOT`, brackets, `lower` / `upper` / `length` / `abs`, `:caller_id`, the type rules and the limits. A condition the service would refuse is a `400` here too.
- **Record writes by the service's rules**: `_version`, `key` (unique per submitter, `409 key_exists` with the `id`), `inc`, `ifVersion` and `if` with their `400`s and `409`s.
- **Sorting** on any sortable column, `null` first ascending, ties by `id`, with cursors bound to their caller, table, `where` and `sort`. The fake's cursors are not the service's; treat both as opaque.
- **File columns**, without a network: the upload hands the bytes to the fake instead of file storage, a ticket attaches once, only by its caller, only to its own table and column, and `fileUrls` answers `blob:` links. File bytes are memory-only: after a reload a file field keeps its `DbFile` and gets no `url`.
- **First use needs no setup.** The database is created by the first call that needs it, and a table no `useCreateTable` made is created by the first record call that names it. Such a table is open (the authenticated group on every API, the anonymous group on `records/list`, `records/get` and `files/download`) and loose: it types a column from the first value written to it, and a condition may name a column it has not seen yet, which reads `null`. A table made with `useCreateTable` is strict like the service's (an unknown column, a wrongly typed value: `400`); creating one under a first-use table's name declares that table and keeps its rows. `seedMock({ tables })` fills first-use tables.
- **Two callers.** The signed-in mock user is the owner and reaches everything. Signed out (`signOut()` on `usePilelyAuth`), the page is a signed-out visitor: the uniform 404 on the owner's hooks, admitted to a record or file API only by a policy naming the anonymous group, on the rows its `rows` holds on; never an update or a delete; no `key`; no `_submitter_user_id` in `where` or in an answer.

**What mock mode does not model**

- **Group membership.** The two platform-wide groups answer under the fixed test ids `@pilely/simple-group`'s fake gives. Any other group holds nobody: a policy naming your own group admits no one, a `deny_group` denies no one, and a group's ownership is not checked. Test staff and ban paths against the real service.
- **Storage nodes, billing and limits.** The fake never answers `no_node`, `node_unavailable`, `write_busy`, `query_timeout`, `storage_over_quota`, `storage_exceeded`, `quota_unavailable`, `out_of_traffic_credits` or `rate_limited`, has no cap on the changes of one `useUpdateTable`, and accepts a file of any size (file storage's cap is not the service's).
- **The minutes a delete takes.** A deleted database is gone at once.
- **Challenges.** A `challenge` is asked for and ignored.

The fake answers at once, so a pending state is never visible in mock mode. See [`@pilely/core`](../core#mock-mode) for the switch, `seedMock()` and `resetMock()`.

## Error codes

Refusals arrive as `PilelyError` in the hook's `error`, with a `code` drawn from `SimpleDbV3ErrorCode`. Match on the code, never on the status. `error.id` and `error.currentVersion` carry the extra field of `key_exists` and `version_conflict`, and are `undefined` otherwise.

| Code | Status | Means |
| --- | --- | --- |
| `bad_request` | 400 | a body that does not parse, a top-level field the route does not define, a value of the wrong type, a condition outside the grammar, a bad or foreign cursor, a bad or used-up upload, a group the owner does not own, `key` from a signed-out visitor, a service field written |
| `bad_forwarded_identity` | 401 | the caller identity forwarded by root is missing or malformed |
| `storage_over_quota` | 402 | the owner is over their storage allowance and the call is not a list, a get or a delete. Shown to the owner only; everyone else gets the uniform 404 |
| `storage_exceeded` | 402 | the owner's storage allowance cannot hold an attached file, or has no room for a new upload. Shown to the owner only |
| `challenge_required` | 403 | root's: a challenge policy the owner set matches this call and it carried no `challenge`; nothing reached the service |
| `challenge_failed` | 403 | root's: the `challenge` sent was malformed, wrong, expired, started through another app, or already used; get and solve a new one |
| `not_found` | 404 | the uniform 404: an unknown id, an app with no database, a caller the route does not admit, a hidden row, a call through another app. Denied and nonexistent are indistinguishable by design |
| `null` | 404 | a path the service does not have: an empty 404 with no envelope |
| `db_already_exists` | 409 | the app already has a database |
| `table_exists` | 409 | the app already has a table of that name |
| `key_exists` | 409 | a keyed create whose submitter already holds a row under that key; nothing was created and `error.id` is that row's id |
| `version_conflict` | 409 | an `ifVersion` that is not the record's `_version`; nothing changed and `error.currentVersion` is the record's version |
| `condition_failed` | 409 | an `if` that does not hold on the row; nothing changed |
| `rate_limited` | 429 | over a rate limit the owner set for the app; answered by root |
| `internal` | 500 | the operation failed; reads retry it automatically |
| `query_timeout` | 500 | the call ran over 5 seconds on the storage node and was stopped; a record write changed nothing. Narrow the `where` or add an index: the same call again does not help, so no hook ever retries it |
| `out_of_traffic_credits` | 503 | the owner has no traffic balance left. Shown to the owner only; everyone else gets the uniform 404 |
| `no_node` | 503 | `useCreateDbApp` only: no storage node is taking new databases right now; retry in a few minutes |
| `node_unavailable` | 503 | the storage node holding the database does not answer, or (on `useCreateDbApp`) the app's previous database is still being removed; retry |
| `write_busy` | 503 | the write waited over 5 seconds for the database's one write slot; retry. A record write changed nothing; a `useCreateDbApp` or `useDeleteDbApp` stopped this way is halfway, and the same call again finishes it |
| `quota_unavailable` | 503 | the storage allowance could not be checked for an upload or an attached file; retry |
| `upload_failed` | file storage's, or `0` | minted by this package, never the service: file storage refused the file's `PUT` (a file over its size cap, an expired link), or the `PUT` never reached it (`0`); no record was written |

The codes this service does not have: there is no `file_too_large`, and no new-row email (`email_not_ready`, `email_check_unavailable`).

## Install

```sh
npm install @pilely/simple-db-v3 @pilely/core @tanstack/react-query
```

`@pilely/core` (`^0.4.5`, the first version that knows the `simple-db-v3` host), `react` (`^18.3 || ^19`) and `@tanstack/react-query` (`^5`) are peer dependencies. Always install with the scope. This is a pre-1.0 package and moves with the platform.
