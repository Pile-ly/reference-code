// The simple-db-v3 query keys. Every key starts
// `["pilely", "simple-db-v3", ...]`, so no entry is ever shared with
// `@pilely/simple-db`, and a write invalidates by prefix.

import { serviceQueryKey } from "@pilely/core";
import type { QueryKey } from "@tanstack/react-query";

import type { ListPageBody } from "./api.js";
import type { DbCondition, DbSort } from "./types.js";

/** What tells one list (or count) of a table from another. */
export interface RecordListParams {
  /** Part of the key: a list keeps only the rows its `where` holds on. */
  where?: DbCondition;
  /** Part of the key, so pages read in different orders never share a
   *  cache entry. */
  sort?: DbSort;
  limit?: number;
  /** Part of the key, so a page carrying download links never shares a
   *  cache entry with one that does not. */
  file_urls?: boolean;
  /** `true` on a `useRecordCount`, whose entry holds a number, not pages. */
  count?: boolean;
}

/** `["pilely", "simple-db-v3", "apps"]` — every `useDbApps(…)` page. */
export const appsKey = (): QueryKey => serviceQueryKey("simple-db-v3", "apps");
/** `["pilely", "simple-db-v3", "apps", { limit, cursor }]` — one `useDbApps(…)` page. */
export const appsPageKey = (params: ListPageBody): QueryKey => [
  ...appsKey(),
  { limit: params.limit, cursor: params.cursor },
];
/** `["pilely", "simple-db-v3", "tables"]` — every `useTables(…)` page. */
export const tablesKey = (): QueryKey => serviceQueryKey("simple-db-v3", "tables");
/** `["pilely", "simple-db-v3", "tables", { limit, cursor }]` — one `useTables(…)` page. */
export const tablesPageKey = (params: ListPageBody): QueryKey => [
  ...tablesKey(),
  { limit: params.limit, cursor: params.cursor },
];
/** `["pilely", "simple-db-v3", "records"]` — every record query of every table. */
export const allRecordsKey = (): QueryKey => serviceQueryKey("simple-db-v3", "records");
/** `["pilely", "simple-db-v3", "records", table]` — every record query of one table. */
export const recordsKey = (table: string): QueryKey => [...allRecordsKey(), table];
/** `["pilely", "simple-db-v3", "records", table, "list"]` — every `useRecords(table, …)`
 *  and `useRecordCount(table, …)`. */
export const recordListsKey = (table: string): QueryKey => [...recordsKey(table), "list"];
/** `["pilely", "simple-db-v3", "records", table, "list", { where, sort, limit, file_urls, count }]` —
 *  one `useRecords(table, …)` (or `useRecordCount(table, …)`, `count: true`). */
export const recordListKey = (table: string, params: RecordListParams): QueryKey => [
  ...recordListsKey(table),
  {
    where: params.where,
    sort: params.sort,
    limit: params.limit,
    file_urls: params.file_urls,
    count: params.count,
  },
];
/** `["pilely", "simple-db-v3", "records", table, "get", id]` — every `useRecord(table, id, …)`
 *  (a prefix: a read with `fileUrls` adds an element, `recordViewKey`). */
export const recordKey = (table: string, id: string | undefined): QueryKey => [...recordsKey(table), "get", id];
/** One `useRecord(table, id, …)`: `recordKey`, plus `{ file_urls: true }`
 *  for a read carrying download links, so it never shares a cache entry
 *  with a read that does not. */
export const recordViewKey = (table: string, id: string | undefined, fileUrls: boolean): QueryKey =>
  fileUrls ? [...recordKey(table, id), { file_urls: true }] : recordKey(table, id);
