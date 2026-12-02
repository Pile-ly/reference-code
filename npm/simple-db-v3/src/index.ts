// @pilely/simple-db-v3 — React hooks over the simple-db-v3 service: a query
// hook for every read, a mutation hook for every write, a `File` as a file
// field's value uploaded in the same call. Render them inside
// @pilely/core's <PilelyProvider>.

export {
  useCreateDbApp,
  useCreateRecord,
  useCreateTable,
  useDbApps,
  useDeleteDbApp,
  useDeleteRecord,
  useRecord,
  useRecordCount,
  useRecords,
  useTables,
  useUpdateRecord,
  useUpdateTable,
} from "./hooks.js";
export type {
  DeleteRecordInput,
  RecordFieldInput,
  RecordFields,
  UpdateRecordInput,
  UpdateTableInput,
  UseCreateRecordOptions,
  UseRecordCountOptions,
  UseRecordOptions,
  UseRecordsOptions,
} from "./hooks.js";
export { CALLER_ID, DB_POLICY_KEYS, NIL_SUBMITTER_ID, conditionText } from "./types.js";
export type { CreateTableBody, DeleteAppOptions, ListPageBody, UpdateTableBody } from "./api.js";
export type {
  DbApp,
  DbAppsPage,
  DbColumn,
  DbColumnType,
  DbCondition,
  DbFile,
  DbListPage,
  DbPolicies,
  DbPolicy,
  DbPolicyKey,
  DbRecord,
  DbSort,
  DbSortDir,
  DbTable,
  DbTablesPage,
  SimpleDbV3ErrorCode,
} from "./types.js";
