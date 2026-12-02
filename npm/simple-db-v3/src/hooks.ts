import { PilelyError, serviceQueryKey, serviceRetry, useServiceContext, useServiceMutation } from "@pilely/core";
import type { ChallengeOption, ServicePage, ServiceQueryOptions } from "@pilely/core";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type {
  InfiniteData,
  QueryKey,
  UseInfiniteQueryOptions,
  UseInfiniteQueryResult,
  UseMutationResult,
  UseQueryResult,
} from "@tanstack/react-query";

import {
  countRecords,
  createApp,
  createRecord,
  createTable,
  deleteApp,
  deleteRecord,
  getRecord,
  listApps,
  listRecords,
  listTables,
  updateRecord,
  updateTable,
} from "./api.js";
import type { CreateTableBody, DeleteAppOptions, ListPageBody, UpdateTableBody } from "./api.js";
import { appsKey, appsPageKey, recordListKey, recordViewKey, recordsKey, tablesKey, tablesPageKey } from "./cache.js";
import type { DbApp, DbAppsPage, DbCondition, DbFile, DbRecord, DbSort, DbTable, DbTablesPage } from "./types.js";

/** What a write may send for a column whose read type is `V`: the same
 *  value, except that a `file` column (`DbFile | null`) takes a browser
 *  `File` or `Blob` to upload into it, or `null` to remove its file. */
export type RecordFieldInput<V> = 0 extends 1 & V ? V : [NonNullable<V>] extends [DbFile] ? Blob | null : V;

/** The fields a write sends: every column of `T` except the fields the
 *  service sets, a `file` column as a `File` / `Blob` (or `null`). */
export type RecordFields<T extends DbRecord> = {
  [K in keyof Omit<T, keyof DbRecord>]?: RecordFieldInput<Omit<T, keyof DbRecord>[K]>;
};

export interface UseRecordsOptions extends ChallengeOption {
  /** Which rows: a condition, e.g. `"done = FALSE AND position >= 10"`.
   *  Left out, every row the caller may see. Part of the cache key. */
  where?: DbCondition;
  /** e.g. `{ by: "position", dir: "asc" }`. Left out, `_created_at_ms`
   *  descending: newest first. Part of the cache key. */
  sort?: DbSort;
  /** Rows per page, 1 to 100; the service defaults to 50. */
  limit?: number;
  /** `true` adds `url`, a download link valid 5 to 10 minutes from the
   *  fetch, to each file field the caller may download. Part of the cache
   *  key. */
  fileUrls?: boolean;
}

/** `useRecordCount`'s options: which rows to count. */
export interface UseRecordCountOptions extends ChallengeOption {
  where?: DbCondition;
}

export interface UseRecordOptions extends ChallengeOption {
  /** `true` adds `url`, a download link valid 5 to 10 minutes from the
   *  fetch, to each file field the caller may download. A read with it has
   *  its own cache entry. */
  fileUrls?: boolean;
}

export interface UseCreateRecordOptions<T extends DbRecord> extends ChallengeOption {
  /** Makes every create create-if-absent: a fixed key, or one derived from
   *  each write's fields (`undefined` sends none). When the submitter
   *  already holds a row under the key, nothing is created and `error`
   *  holds `PilelyError` `409 key_exists` with that row's `id`. */
  key?: string | ((fields: RecordFields<T>) => string | undefined);
}

export interface UpdateRecordInput<T extends DbRecord> {
  id: string;
  /** The columns to set; `{}` when `inc` alone changes the record. */
  patch: RecordFields<T>;
  /** Adds each number to its `integer` / `real` column; none also in
   *  `patch`. */
  inc?: { [K in keyof RecordFields<T>]?: number };
  /** The record's `_version` must equal it, else `409 version_conflict`
   *  with `currentVersion` on the error. */
  ifVersion?: number;
  /** A condition that must hold on the record as it is now, else `409
   *  condition_failed`. */
  if?: DbCondition;
}

/** `useDeleteRecord`'s variables when the delete is conditional; a bare id
 *  is an unconditional delete. */
export interface DeleteRecordInput {
  id: string;
  /** The record's `_version` must equal it, else `409 version_conflict`
   *  and the record is kept. */
  ifVersion?: number;
}

export interface UpdateTableInput extends UpdateTableBody {
  table: string;
}

// ── Reads and their retry rule ───────────────────────────────────────────

/**
 * `@pilely/core`'s retry rule plus one code: a `query_timeout` (500) is
 * never retried. The call ran over the storage node's time limit, and the
 * same call again runs over it too. Everything else follows core: a 4xx
 * never, a 5xx or a network failure up to three times.
 */
function dbRetry(loaded: boolean): (failureCount: number, error: Error) => boolean {
  const coreRetry = serviceRetry(loaded);
  return (failureCount, error) => {
    if (error instanceof PilelyError && error.code === "query_timeout") {
      return false;
    }
    return coreRetry(failureCount, error);
  };
}

/** Core's `useServiceQuery` with this package's retry rule. Core's hook
 *  sets `retry` itself, so the read hooks build on `useQuery` here. */
function useDbQuery<TData>(hookName: string, options: ServiceQueryOptions<TData, TData>): UseQueryResult<TData, Error> {
  const context = useServiceContext(hookName);
  return useQuery<TData, Error, TData, QueryKey>(
    {
      ...options,
      enabled: context.ready && (options.enabled ?? true),
      retry: dbRetry(context.loaded),
    },
    context.queryClient,
  );
}

function flattenRows<TRow, TCursor>(data: InfiniteData<ServicePage<TRow, TCursor>, TCursor | null>): TRow[] {
  return data.pages.flatMap((page) => page.rows);
}

/** Core's `useServiceInfiniteQuery` with this package's retry rule: `data`
 *  is every loaded row, flattened; `hasNextPage` / `fetchNextPage` walk the
 *  cursor. */
function useDbInfiniteQuery<TRow, TCursor>(
  hookName: string,
  options: { queryKey: QueryKey; fetchPage: (cursor: TCursor | null) => Promise<ServicePage<TRow, TCursor>> },
): UseInfiniteQueryResult<TRow[], Error> {
  const context = useServiceContext(hookName);
  const { fetchPage } = options;
  const queryOptions: UseInfiniteQueryOptions<
    ServicePage<TRow, TCursor>,
    Error,
    TRow[],
    QueryKey,
    TCursor | null
  > = {
    queryKey: options.queryKey,
    queryFn: ({ pageParam }) => fetchPage(pageParam as TCursor | null),
    initialPageParam: null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    select: flattenRows,
    enabled: context.ready,
    retry: dbRetry(context.loaded),
  };
  return useInfiniteQuery(queryOptions, context.queryClient);
}

// ── Records ──────────────────────────────────────────────────────────────

/**
 * The records of `table` that `where` holds on, in `sort` order (newest
 * first by default), as an infinite query over the service's cursor: `data`
 * is every loaded record, flattened; `hasNextPage` / `fetchNextPage` load
 * the next page.
 */
export function useRecords<T extends DbRecord>(
  table: string,
  options: UseRecordsOptions = {},
): UseInfiniteQueryResult<T[], Error> {
  const { where, sort, limit, fileUrls, challenge } = options;
  return useDbInfiniteQuery<T, string>("useRecords", {
    queryKey: recordListKey(table, { where, sort, limit, ...(fileUrls ? { file_urls: true } : {}) }),
    fetchPage: async (cursor) => {
      const page = await listRecords<T>(
        table,
        {
          ...(where !== undefined ? { where } : {}),
          ...(sort ? { sort } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(fileUrls ? { file_urls: true } : {}),
          ...(cursor ? { cursor } : {}),
        },
        { challenge },
      );
      return { rows: page.records, nextCursor: page.next_cursor };
    },
  });
}

/**
 * How many records of `table` `where` holds on, among those the caller may
 * see, from `records/list`'s `count: true`: one call, whatever the number.
 * Prefer it to walking the records for "how many". Refreshed after every
 * record write on the table.
 */
export function useRecordCount(table: string, options: UseRecordCountOptions = {}): UseQueryResult<number, Error> {
  const { where, challenge } = options;
  return useDbQuery<number>("useRecordCount", {
    queryKey: recordListKey(table, { where, count: true }),
    queryFn: () => countRecords(table, { ...(where !== undefined ? { where } : {}), challenge }),
  });
}

/** One record. An `undefined` id disables the query, so a dependent read
 *  needs no condition around the hook. `{ fileUrls: true }` adds a download
 *  `url` to each file field the caller may download. */
export function useRecord<T extends DbRecord>(
  table: string,
  id: string | undefined,
  options: UseRecordOptions = {},
): UseQueryResult<T, Error> {
  const { fileUrls, challenge } = options;
  return useDbQuery<T>("useRecord", {
    queryKey: recordViewKey(table, id, fileUrls === true),
    queryFn: () => getRecord<T>(table, id as string, { ...(fileUrls ? { fileUrls: true } : {}), challenge }),
    enabled: id !== undefined,
  });
}

/** A record write on `table` refreshes every list, count and single-record
 *  read of that table, and nothing else. */
const recordWriteKeys = (table: string): QueryKey[] => [recordsKey(table)];

/**
 * Creates a record in `table`. A `File` or `Blob` as a `file` field's value
 * is uploaded in the same call (`upload/start`, the `PUT` to file storage,
 * then the create that attaches it). Nothing in the cache changes until the
 * service answers; then every read of the table refreshes. With `key`,
 * every create is create-if-absent (`409 key_exists` when the row exists).
 */
export function useCreateRecord<T extends DbRecord>(
  table: string,
  options: UseCreateRecordOptions<T> = {},
): UseMutationResult<T, Error, RecordFields<T>> {
  const { challenge } = options;
  const keyOption = options.key;
  return useServiceMutation<T, RecordFields<T>>("useCreateRecord", {
    mutationFn: (fields) => {
      const key = typeof keyOption === "function" ? keyOption(fields) : keyOption;
      return createRecord<T>(table, fields as Record<string, unknown>, {
        ...(key !== undefined ? { key } : {}),
        challenge,
      });
    },
    invalidates: () => recordWriteKeys(table),
  });
}

/**
 * Changes a record of `table`: `{ id, patch, inc?, ifVersion?, if? }`. A
 * `File` or `Blob` in `patch` is uploaded first and replaces the field's
 * file; `null` removes it. Nothing in the cache changes until the service
 * answers; then every read of the table refreshes.
 */
export function useUpdateRecord<T extends DbRecord>(
  table: string,
  options: ChallengeOption = {},
): UseMutationResult<T, Error, UpdateRecordInput<T>> {
  const { challenge } = options;
  return useServiceMutation<T, UpdateRecordInput<T>>("useUpdateRecord", {
    mutationFn: ({ id, patch, inc, ifVersion, if: condition }) =>
      updateRecord<T>(table, id, patch as Record<string, unknown>, {
        ...(inc !== undefined ? { inc: inc as Record<string, number> } : {}),
        ...(ifVersion !== undefined ? { ifVersion } : {}),
        ...(condition !== undefined ? { if: condition } : {}),
        challenge,
      }),
    invalidates: () => recordWriteKeys(table),
  });
}

/** Deletes a record of `table` and the files it holds: its id, or
 *  `{ id, ifVersion }`. `data` is the deleted id. Every read of the table
 *  refreshes once the service answered. */
export function useDeleteRecord(
  table: string,
  options: ChallengeOption = {},
): UseMutationResult<string, Error, string | DeleteRecordInput> {
  const { challenge } = options;
  return useServiceMutation<string, string | DeleteRecordInput>("useDeleteRecord", {
    mutationFn: (input) => {
      const { id, ifVersion } = typeof input === "string" ? { id: input, ifVersion: undefined } : input;
      return deleteRecord(table, id, { ...(ifVersion !== undefined ? { ifVersion } : {}), challenge });
    },
    invalidates: () => recordWriteKeys(table),
  });
}

// ── Tables (owner-only) ──────────────────────────────────────────────────

/** The body a list hook sends: only the params the caller set. */
function pageBody({ limit, cursor }: ListPageBody): ListPageBody {
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

/**
 * One page of the app's tables with their definitions, in name order:
 * `data` is `{ tables, nextCursor }`. No params means the first page; pass
 * `nextCursor` back as `cursor` for the next one. Owner-only.
 */
export function useTables(
  params: ListPageBody = {},
  options: ChallengeOption = {},
): UseQueryResult<DbTablesPage, Error> {
  const body = pageBody(params);
  const { challenge } = options;
  return useDbQuery<DbTablesPage>("useTables", {
    queryKey: tablesPageKey(body),
    queryFn: () => listTables(body, { challenge }),
  });
}

/** Creates a table with its columns, `policies` (omitted: every record and
 *  file API owner-only), `deny_group` and `indexes`. Owner-only — a setup
 *  step for the app's own admin screens, never something a visitor's page
 *  load does. There is no route that drops a table, or drops, renames or
 *  retypes a column. */
export function useCreateTable(options: ChallengeOption = {}): UseMutationResult<DbTable, Error, CreateTableBody> {
  const { challenge } = options;
  return useServiceMutation<DbTable, CreateTableBody>("useCreateTable", {
    mutationFn: (body) => createTable(body, { challenge }),
    invalidates: () => [tablesKey()],
  });
}

/** Changes a table: `{ table, add_columns?, policies?, deny_group?,
 *  indexes? }`, at least one of the four. A field that is sent replaces
 *  that setting whole, except `add_columns`, which only adds. A change of
 *  policies or deny group applies from the next request, to rows stored
 *  earlier too, so every read of the table refreshes. `data` is the whole
 *  table after the change. Owner-only. */
export function useUpdateTable(options: ChallengeOption = {}): UseMutationResult<DbTable, Error, UpdateTableInput> {
  const { challenge } = options;
  return useServiceMutation<DbTable, UpdateTableInput>("useUpdateTable", {
    mutationFn: ({ table, ...body }) => updateTable(table, body, { challenge }),
    invalidates: (_table, { table }) => [tablesKey(), recordsKey(table)],
  });
}

// ── The database (owner-only) ────────────────────────────────────────────

/**
 * One page of the caller's databases, newest first: `data` is `{ apps,
 * nextCursor }`. Called from a page it holds only this app's database, and
 * only when the caller owns it; `apps: []` otherwise.
 */
export function useDbApps(params: ListPageBody = {}, options: ChallengeOption = {}): UseQueryResult<DbAppsPage, Error> {
  const body = pageBody(params);
  const { challenge } = options;
  return useDbQuery<DbAppsPage>("useDbApps", {
    queryKey: appsPageKey(body),
    queryFn: () => listApps(body, { challenge }),
  });
}

/** Creates this app's database. Once per app, before its first table.
 *  Owner-only. */
export function useCreateDbApp(options: ChallengeOption = {}): UseMutationResult<DbApp, Error, void> {
  const { challenge } = options;
  return useServiceMutation<DbApp, void>("useCreateDbApp", {
    mutationFn: () => createApp({ challenge }),
    invalidates: () => [appsKey()],
  });
}

/** Deletes this app's database — every table, every record and every file,
 *  with no undo. Every query of this package refreshes. Owner-only. */
export function useDeleteDbApp(
  options: ChallengeOption = {},
): UseMutationResult<string, Error, DeleteAppOptions | void> {
  const { challenge } = options;
  return useServiceMutation<string, DeleteAppOptions | void>("useDeleteDbApp", {
    mutationFn: (input) => deleteApp({ challenge, ...(input ?? {}) }),
    invalidates: () => [serviceQueryKey("simple-db-v3")],
  });
}
