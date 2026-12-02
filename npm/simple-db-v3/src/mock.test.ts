import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock mode is a build-time switch read when modules load, so it is set
// before any import below is evaluated.
vi.hoisted(() => {
  vi.stubEnv("VITE_PILELY_MOCK", "1");
});

import { appId, call, PilelyError, resetMock, seedMock } from "@pilely/core";
import type { PilelyClient } from "@pilely/core";
import {
  countRecords,
  createApp,
  createRecord,
  createTable,
  deleteApp,
  deleteRecord,
  getRecord,
  listAllRecords,
  listApps,
  listRecords,
  listTables,
  putUpload,
  startUpload,
  updateRecord,
  updateTable,
} from "./api.js";
import { MOCK_ANON_GROUP, MOCK_AUTH_GROUP } from "./mock.js";
import { CALLER_ID, NIL_SUBMITTER_ID } from "./types.js";
import type { DbFile, DbRecord } from "./types.js";

interface Todo extends DbRecord {
  title: string | null;
  done: boolean | null;
  position: number | null;
}

interface Photo extends DbRecord {
  image: DbFile | null;
}

let globalFetchSpy: ReturnType<typeof vi.fn>;

function pilely(): PilelyClient {
  const client = (globalThis as { window?: { pilely?: PilelyClient } }).window?.pilely;
  if (!client) throw new Error("window.pilely is not set");
  return client;
}

beforeEach(async () => {
  (globalThis as { window?: unknown }).window = {};
  globalFetchSpy = vi.fn();
  (globalThis as { fetch?: unknown }).fetch = globalFetchSpy;
  resetMock();
  // Any core call puts the mock runtime on window.pilely; app code then
  // signs in through it exactly as it would through client.js.
  appId();
  await pilely().signIn();
});

afterEach(() => {
  expect(globalFetchSpy).not.toHaveBeenCalled();
  resetMock();
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { fetch?: unknown }).fetch;
});

afterAll(() => {
  vi.unstubAllEnvs();
});

const TODOS = {
  table: "todos",
  columns: [
    { name: "title", type: "text" as const },
    { name: "done", type: "boolean" as const, default: false },
    { name: "position", type: "integer" as const },
  ],
};

const NOT_FOUND = { status: 404, code: "not_found" };
const BAD = { status: 400, code: "bad_request" };

describe("simple-db-v3 fake: the database", () => {
  it("lists nothing until first use or createApp; a second create is db_already_exists", async () => {
    expect(await listApps()).toEqual({ apps: [], nextCursor: null });
    const app = await createApp();
    expect(app).toEqual({ app_id: "mock-app", owner_handle: "mock_user", created_time_stamp: expect.any(Number) });
    expect(await listApps()).toEqual({ apps: [app], nextCursor: null });
    await expect(createApp()).rejects.toMatchObject({ status: 409, code: "db_already_exists" });
  });

  it("createApp on a database made by first use answers 200 once", async () => {
    await createRecord("notes", { body: "hi" });
    expect((await createApp()).app_id).toBe("mock-app");
    await expect(createApp()).rejects.toMatchObject({ code: "db_already_exists" });
  });

  it("deleteApp drops every table and record; after it the app has no database", async () => {
    await createTable(TODOS);
    await createRecord("todos", { title: "a" });
    expect(await deleteApp()).toBe("mock-app");
    expect(await listApps()).toEqual({ apps: [], nextCursor: null });
    await expect(deleteApp()).rejects.toMatchObject(NOT_FOUND);
    expect((await listTables()).tables).toEqual([]);
  });

  it("the owner's routes answer a signed-out visitor the uniform 404", async () => {
    await createTable(TODOS);
    pilely().signOut();
    for (const attempt of [
      () => listApps(),
      () => createApp(),
      () => deleteApp(),
      () => createTable({ table: "x", columns: [{ name: "a", type: "text" }] }),
      () => listTables(),
      () => updateTable("todos", { indexes: [] }),
    ]) {
      await expect(attempt()).rejects.toMatchObject(NOT_FOUND);
    }
  });

  it("an unknown top-level field is a 400, never ignored", async () => {
    await createTable(TODOS);
    const base = "/apps/mock-app";
    for (const [path, body] of [
      ["/apps/list", { nope: 1 }],
      [`${base}/delete`, { nope: 1 }],
      [`${base}/tables/create`, { ...TODOS, table: "t2", sorts: [] }],
      [`${base}/tables/list`, { nope: 1 }],
      [`${base}/tables/todos/update`, { new_row_email: "each" }],
      [`${base}/tables/todos/records/create`, { fields: {}, nope: 1 }],
      [`${base}/tables/todos/records/list`, { eq: {} }],
      [`${base}/tables/todos/records/x/get`, { consistent: true }],
      [`${base}/tables/todos/records/x/update`, { fields: { title: "a" }, nope: 1 }],
      [`${base}/tables/todos/records/x/delete`, { nope: 1 }],
    ] as const) {
      await expect(call({ service: "simple-db-v3", path, body })).rejects.toMatchObject(BAD);
    }
  });

  it("a path that is not one of the 12 routes has no mock", async () => {
    await expect(
      call({ service: "simple-db-v3", path: "/apps/mock-app/tables/todos/records/x/files/photo/download" }),
    ).rejects.toThrow("no mock for simple-db-v3");
    await expect(call({ service: "simple-db-v3", path: "/apps/mock-app/tables/todos/notify/set" })).rejects.toThrow(
      "no mock for simple-db-v3",
    );
  });
});

describe("simple-db-v3 fake: tables", () => {
  it("create answers the table object: columns, policies, deny_group, indexes, created_at_ms and nothing else", async () => {
    const table = await createTable({
      ...TODOS,
      policies: { "records/list": [{ group: MOCK_AUTH_GROUP, rows: `_submitter_user_id = ${CALLER_ID}` }] },
      indexes: ["position"],
    });
    expect(table).toEqual({
      name: "todos",
      columns: TODOS.columns,
      policies: { "records/list": [{ group: MOCK_AUTH_GROUP, rows: "_submitter_user_id = :caller_id" }] },
      deny_group: null,
      indexes: ["position"],
      created_at_ms: expect.any(Number),
    });
    expect(table).not.toHaveProperty("new_row_email");
    await expect(createTable(TODOS)).rejects.toMatchObject({ status: 409, code: "table_exists" });
  });

  it("list pages in name order with a cursor", async () => {
    for (const name of ["b_table", "a_table", "c_table"]) {
      await createTable({ table: name, columns: [{ name: "x", type: "text" }] });
    }
    const first = await listTables({ limit: 2 });
    expect(first.tables.map((t) => t.name)).toEqual(["a_table", "b_table"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listTables({ limit: 2, cursor: first.nextCursor as string });
    expect(second.tables.map((t) => t.name)).toEqual(["c_table"]);
    expect(second.nextCursor).toBeNull();
    await expect(listTables({ cursor: "nope" })).rejects.toMatchObject(BAD);
    await expect(listTables({ limit: 101 })).rejects.toMatchObject(BAD);
  });

  it("refuses bad definitions with a 400 and saves nothing", async () => {
    const column = { name: "title", type: "text" as const };
    for (const body of [
      { table: "Bad", columns: [column] },
      { table: "t", columns: [] },
      { table: "t", columns: [{ name: "id", type: "text" as const }] },
      { table: "t", columns: [{ name: "_x", type: "text" as const }] },
      { table: "t", columns: [column, column] },
      { table: "t", columns: [{ name: "n", type: "integer" as const, default: "x" }] },
      { table: "t", columns: [{ name: "f", type: "file" as const, default: "x" }] },
      { table: "t", columns: [column], policies: { "records/list": [] } },
      { table: "t", columns: [column], policies: { "records/list": [{ group: "g", rows: "nope = 1" }] } },
      { table: "t", columns: [column], policies: { "records/list": [{ group: "g", rows: "title = 5" }] } },
      { table: "t", columns: [column], deny_group: MOCK_ANON_GROUP },
      { table: "t", columns: [column], indexes: ["title", "title"] },
      { table: "t", columns: [column], indexes: ["missing"] },
      { table: "t", columns: [column], indexes: Array.from({ length: 11 }, () => "title") },
    ]) {
      await expect(createTable(body as never)).rejects.toMatchObject(BAD);
    }
    await expect(
      call({ service: "simple-db-v3", path: "/apps/mock-app/tables/create", body: { table: "t", columns: [column], policies: { "records/nope": [] } } }),
    ).rejects.toMatchObject(BAD);
    expect((await listTables()).tables).toEqual([]);
  });

  it("update adds columns, and replaces policies, deny_group and indexes whole; all parts or none", async () => {
    await createTable({ ...TODOS, indexes: ["position"] });
    const row = await createRecord<Todo & { priority: number | null }>("todos", { title: "a" });

    const updated = await updateTable("todos", {
      add_columns: [{ name: "priority", type: "integer", default: 0 }],
      policies: { "records/list": [{ group: MOCK_ANON_GROUP, rows: "priority >= 0" }] },
      deny_group: "bannedGroup000000000001",
      indexes: ["priority"],
    });
    expect(updated.columns.map((c) => c.name)).toEqual(["title", "done", "position", "priority"]);
    expect(updated.policies).toEqual({ "records/list": [{ group: MOCK_ANON_GROUP, rows: "priority >= 0" }] });
    expect(updated.deny_group).toBe("bannedGroup000000000001");
    expect(updated.indexes).toEqual(["priority"]);
    // An existing row reads the new column as its default.
    expect((await getRecord<Todo & { priority: number | null }>("todos", row.id)).priority).toBe(0);

    expect((await updateTable("todos", { deny_group: null })).deny_group).toBeNull();
    expect((await updateTable("todos", { indexes: [] })).indexes).toEqual([]);

    await expect(updateTable("todos", {})).rejects.toMatchObject(BAD);
    await expect(updateTable("todos", { add_columns: [{ name: "title", type: "text" }] })).rejects.toMatchObject(BAD);
    // A good part beside a bad one changes nothing.
    await expect(
      updateTable("todos", { add_columns: [{ name: "extra", type: "text" }], indexes: ["missing"] }),
    ).rejects.toMatchObject(BAD);
    expect((await listTables()).tables[0]?.columns.map((c) => c.name)).not.toContain("extra");
    await expect(updateTable("missing", { indexes: [] })).rejects.toMatchObject(NOT_FOUND);
  });
});

describe("simple-db-v3 fake: records", () => {
  it("create → list → get → update → delete through the real wrapper", async () => {
    await createTable(TODOS);
    const created = await createRecord<Todo>("todos", { title: "first", position: 10 });
    expect(created).toEqual({
      id: expect.any(String),
      title: "first",
      done: false,
      position: 10,
      _submitter_user_id: "mock-user",
      _created_at_ms: expect.any(Number),
      _updated_at_ms: created._created_at_ms,
      _version: 1,
      _key: null,
    });
    expect(created).not.toHaveProperty("_submitter_handle");

    expect(await listRecords<Todo>("todos")).toEqual({ records: [created], next_cursor: null });
    expect(await getRecord<Todo>("todos", created.id)).toEqual(created);

    const updated = await updateRecord<Todo>("todos", created.id, { done: true }, { inc: { position: 1 } });
    expect(updated).toMatchObject({ done: true, position: 11, title: "first", _version: 2 });
    expect(updated._updated_at_ms).toBeGreaterThan(created._updated_at_ms);

    expect(await deleteRecord("todos", created.id)).toBe(created.id);
    const gone = getRecord("todos", created.id);
    await expect(gone).rejects.toBeInstanceOf(PilelyError);
    await expect(gone).rejects.toMatchObject({ ...NOT_FOUND, reason: "not found" });
  });

  it("a strict table refuses an unknown column, a wrong type and a service field", async () => {
    await createTable(TODOS);
    await expect(createRecord("todos", { nope: 1 })).rejects.toMatchObject(BAD);
    await expect(createRecord("todos", { title: 5 })).rejects.toMatchObject(BAD);
    await expect(createRecord("todos", { position: 1.5 })).rejects.toMatchObject(BAD);
    await expect(createRecord("todos", { _version: 3 })).rejects.toMatchObject(BAD);
    await expect(createRecord("todos", { id: "x" })).rejects.toMatchObject(BAD);
    await expect(createRecord("todos", { title: "x".repeat(17_000) })).rejects.toMatchObject(BAD);
    expect((await createRecord<Todo>("todos", { title: null })).title).toBeNull();
  });

  it("a keyed create is create-if-absent per submitter: key_exists carries the existing id", async () => {
    await createTable(TODOS);
    const first = await createRecord<Todo>("todos", { title: "mine" }, { key: "profile" });
    expect(first._key).toBe("profile");
    await expect(createRecord("todos", { title: "again" }, { key: "profile" })).rejects.toMatchObject({
      status: 409,
      code: "key_exists",
      id: first.id,
    });
    expect(await countRecords("todos")).toBe(1);
    await expect(createRecord("todos", {}, { key: "bad key!" })).rejects.toMatchObject(BAD);
  });

  it("lists filter by where, sort by any sortable column, and page with a cursor bound to the list", async () => {
    await createTable(TODOS);
    for (const [title, position, done] of [
      ["c", 3, false],
      ["a", 1, true],
      ["d", 4, false],
      ["b", 2, false],
      ["n", null, false],
    ] as const) {
      await createRecord("todos", { title, position, done });
    }
    const titles = async (body: Parameters<typeof listRecords>[1]) =>
      (await listRecords<Todo>("todos", body)).records.map((r) => r.title);

    // Newest first by default.
    expect(await titles({})).toEqual(["n", "b", "d", "a", "c"]);
    // Rows whose value is null come first ascending and last descending.
    expect(await titles({ sort: { by: "position", dir: "asc" } })).toEqual(["n", "a", "b", "c", "d"]);
    expect(await titles({ sort: { by: "position", dir: "desc" } })).toEqual(["d", "c", "b", "a", "n"]);
    expect(await titles({ where: "done = FALSE AND position >= 2", sort: { by: "title", dir: "asc" } })).toEqual([
      "b",
      "c",
      "d",
    ]);
    expect(await countRecords("todos", { where: "done = FALSE AND position >= 2" })).toBe(3);
    expect(await countRecords("todos")).toBe(5);

    const body = { sort: { by: "position", dir: "asc" as const }, limit: 2 };
    const first = await listRecords<Todo>("todos", body);
    expect(first.records.map((r) => r.title)).toEqual(["n", "a"]);
    const second = await listRecords<Todo>("todos", { ...body, cursor: first.next_cursor as string });
    expect(second.records.map((r) => r.title)).toEqual(["b", "c"]);
    const third = await listRecords<Todo>("todos", { ...body, cursor: second.next_cursor as string });
    expect(third).toMatchObject({ records: [{ title: "d" }], next_cursor: null });
    expect((await listAllRecords<Todo>("todos", { sort: body.sort })).map((r) => r.title)).toEqual(["n", "a", "b", "c", "d"]);

    // A cursor continues only the same where and sort.
    await expect(
      listRecords("todos", { sort: { by: "position", dir: "desc" }, cursor: first.next_cursor as string }),
    ).rejects.toMatchObject(BAD);
    await expect(listRecords("todos", { ...body, where: "done = TRUE", cursor: first.next_cursor as string })).rejects.toMatchObject(BAD);
  });

  it("refuses a condition outside the grammar, an unsortable sort and a bad limit", async () => {
    await createTable({ ...TODOS, columns: [...TODOS.columns, { name: "meta", type: "json" }] });
    await expect(listRecords("todos", { where: "title == 'a'" })).rejects.toMatchObject(BAD);
    await expect(listRecords("todos", { where: "nope = 1" })).rejects.toMatchObject(BAD);
    await expect(listRecords("todos", { where: `_submitter_user_id = ${CALLER_ID}` })).rejects.toMatchObject(BAD);
    await expect(listRecords("todos", { sort: { by: "meta", dir: "asc" } })).rejects.toMatchObject(BAD);
    await expect(listRecords("todos", { sort: { by: "nope", dir: "asc" } })).rejects.toMatchObject(BAD);
    await expect(listRecords("todos", { limit: 0 })).rejects.toMatchObject(BAD);
    await expect(
      call({ service: "simple-db-v3", path: "/apps/mock-app/tables/todos/records/list", body: { where: { title: "a" } } }),
    ).rejects.toMatchObject(BAD);
  });

  it("update: if_version, if and inc with the service's 400s and 409s", async () => {
    await createTable(TODOS);
    const row = await createRecord<Todo>("todos", { title: "a", position: 1 });

    await expect(updateRecord("todos", row.id, { title: "b" }, { ifVersion: 9 })).rejects.toMatchObject({
      status: 409,
      code: "version_conflict",
      currentVersion: 1,
    });
    await expect(updateRecord("todos", row.id, { title: "b" }, { if: "position > 5" })).rejects.toMatchObject({
      status: 409,
      code: "condition_failed",
    });
    expect((await getRecord<Todo>("todos", row.id)).title).toBe("a");

    const claimed = await updateRecord<Todo>("todos", row.id, { title: "b" }, { ifVersion: 1, if: "position = 1" });
    expect(claimed).toMatchObject({ title: "b", _version: 2 });
    const counted = await updateRecord<Todo>("todos", row.id, {}, { inc: { position: 4 } });
    expect(counted).toMatchObject({ position: 5, _version: 3 });

    await expect(updateRecord("todos", row.id, {})).rejects.toMatchObject(BAD);
    await expect(updateRecord("todos", row.id, { position: 1 }, { inc: { position: 1 } })).rejects.toMatchObject(BAD);
    await expect(updateRecord("todos", row.id, {}, { inc: { title: 1 } })).rejects.toMatchObject(BAD);
    await expect(updateRecord("todos", row.id, {}, { inc: { position: 0.5 } })).rejects.toMatchObject(BAD);
    await expect(updateRecord("todos", row.id, { title: "c" }, { if: `title = ${CALLER_ID}` })).rejects.toMatchObject(BAD);
    await expect(updateRecord("todos", row.id, { title: "c" }, { ifVersion: 0 })).rejects.toMatchObject(BAD);
    await expect(updateRecord("todos", "missing", { title: "c" })).rejects.toMatchObject(NOT_FOUND);
  });

  it("delete: if_version keeps the row on a conflict", async () => {
    await createTable(TODOS);
    const row = await createRecord<Todo>("todos", { title: "a" });
    await expect(deleteRecord("todos", row.id, { ifVersion: 4 })).rejects.toMatchObject({
      code: "version_conflict",
      currentVersion: 1,
    });
    expect(await deleteRecord("todos", row.id, { ifVersion: 1 })).toBe(row.id);
    await expect(deleteRecord("todos", row.id)).rejects.toMatchObject(NOT_FOUND);
  });
});

describe("simple-db-v3 fake: first use and seeds", () => {
  it("a table no tables/create made is created, open and loose, by the first record call", async () => {
    const created = await createRecord<DbRecord & { body: string }>("notes", { body: "hi", stars: 3 });
    expect(created.body).toBe("hi");
    const [table] = (await listTables()).tables;
    expect(table).toMatchObject({
      name: "notes",
      columns: [
        { name: "body", type: "text" },
        { name: "stars", type: "integer" },
      ],
      deny_group: null,
      indexes: [],
    });
    expect(table?.policies["records/list"]).toEqual([
      { group: MOCK_ANON_GROUP, rows: "" },
      { group: MOCK_AUTH_GROUP, rows: "" },
    ]);
    expect(table?.policies["records/create"]).toEqual([{ group: MOCK_AUTH_GROUP, rows: "" }]);
    // A condition may name a column the table has not seen yet.
    expect((await listRecords("notes", { where: "pinned = TRUE" })).records).toEqual([]);
    expect((await listRecords("notes", { where: "stars >= 3 AND body LIKE 'h%'" })).records).toHaveLength(1);
  });

  it("tables/create under a first-use table's name declares it and keeps its rows", async () => {
    await createRecord("todos", { title: "early", scratch: 1 });
    const table = await createTable(TODOS);
    expect(table.columns).toEqual(TODOS.columns);
    expect(table.policies).toEqual({});
    const [row] = (await listRecords<Todo>("todos")).records;
    expect(row).toMatchObject({ title: "early", done: false, position: null });
    expect(row).not.toHaveProperty("scratch");
    await expect(createRecord("todos", { scratch: 2 })).rejects.toMatchObject(BAD);
    await expect(createTable(TODOS)).rejects.toMatchObject({ code: "table_exists" });
  });

  it("seedMock({ tables }) creates rows as the mock user's", async () => {
    seedMock({ tables: { notes: [{ body: "one" }, { body: "two", _version: 9, id: "x" }] } });
    const rows = (await listRecords<DbRecord & { body: string }>("notes")).records;
    expect(rows.map((r) => r.body).sort()).toEqual(["one", "two"]);
    expect(rows.every((r) => r._submitter_user_id === "mock-user" && r._version === 1)).toBe(true);
  });
});

describe("simple-db-v3 fake: a signed-out visitor", () => {
  it("reads a first-use table, cannot write to it, and never sees _submitter_user_id", async () => {
    const mine = await createRecord<DbRecord & { body: string }>("notes", { body: "hi" });
    pilely().signOut();
    const [seen] = (await listRecords<DbRecord & { body: string }>("notes")).records;
    expect(seen?.body).toBe("hi");
    expect(seen).not.toHaveProperty("_submitter_user_id");
    expect(await getRecord("notes", mine.id)).not.toHaveProperty("_submitter_user_id");
    await expect(createRecord("notes", { body: "no" })).rejects.toMatchObject(NOT_FOUND);
    await expect(updateRecord("notes", mine.id, { body: "no" })).rejects.toMatchObject(NOT_FOUND);
    await expect(deleteRecord("notes", mine.id)).rejects.toMatchObject(NOT_FOUND);
    await expect(listRecords("notes", { where: "_submitter_user_id = 'mock-user'" })).rejects.toMatchObject(BAD);
  });

  it("is admitted only by a policy naming the anonymous group, on the rows its rows holds on", async () => {
    await createTable({
      ...TODOS,
      policies: {
        "records/list": [{ group: MOCK_ANON_GROUP, rows: "done = TRUE" }],
        "records/get": [{ group: MOCK_ANON_GROUP, rows: "done = TRUE" }],
        "records/create": [{ group: MOCK_ANON_GROUP, rows: "position >= 0" }],
        "records/update": [{ group: MOCK_ANON_GROUP, rows: "" }],
        "records/delete": [{ group: MOCK_ANON_GROUP, rows: "" }],
      },
    });
    const shown = await createRecord<Todo>("todos", { title: "shown", done: true });
    const hidden = await createRecord<Todo>("todos", { title: "hidden", done: false });

    pilely().signOut();
    expect((await listRecords<Todo>("todos")).records.map((r) => r.title)).toEqual(["shown"]);
    expect(await countRecords("todos")).toBe(1);
    expect((await getRecord<Todo>("todos", shown.id)).title).toBe("shown");
    await expect(getRecord("todos", hidden.id)).rejects.toMatchObject(NOT_FOUND);

    // The new row must satisfy the policy's rows; it is stamped with the nil id.
    const made = await createRecord<Todo>("todos", { title: "visitor", position: 1 });
    expect(made).not.toHaveProperty("_submitter_user_id");
    await expect(createRecord("todos", { title: "no", position: -1 })).rejects.toMatchObject(NOT_FOUND);
    await expect(createRecord("todos", { title: "no", position: 1 }, { key: "k" })).rejects.toMatchObject(BAD);

    // Never update or delete, whatever the policies say.
    await expect(updateRecord("todos", shown.id, { title: "x" })).rejects.toMatchObject(NOT_FOUND);
    await expect(deleteRecord("todos", shown.id)).rejects.toMatchObject(NOT_FOUND);

    await pilely().signIn();
    expect((await getRecord<Todo>("todos", made.id))._submitter_user_id).toBe(NIL_SUBMITTER_ID);
  });

  it(":caller_id never holds for them; a group of the owner's own holds nobody", async () => {
    await createTable({
      ...TODOS,
      policies: { "records/list": [{ group: MOCK_ANON_GROUP, rows: `_submitter_user_id = ${CALLER_ID}` }] },
    });
    await createTable({
      table: "staff_only",
      columns: [{ name: "x", type: "text" }],
      policies: { "records/list": [{ group: "staffGroup0000000000001", rows: "" }] },
    });
    await createRecord("todos", { title: "a" });
    pilely().signOut();
    expect((await listRecords("todos")).records).toEqual([]);
    await expect(listRecords("staff_only")).rejects.toMatchObject(NOT_FOUND);
  });
});

describe("simple-db-v3 fake: file columns", () => {
  const PHOTOS = { table: "photos", columns: [{ name: "image", type: "file" as const }] };

  it("a File in a create is uploaded to the fake and attached; file_urls adds a link; nothing reaches the network", async () => {
    await createTable(PHOTOS);
    const file = new Blob(["png!"], { type: "image/png" });
    const created = await createRecord<Photo>("photos", { image: file });
    expect(created.image).toEqual({
      file_id: expect.stringMatching(/^[A-Za-z0-9]{22}$/),
      content_type: "image/png",
      size_bytes: 4,
    });
    expect((await getRecord<Photo>("photos", created.id)).image).not.toHaveProperty("url");
    expect((await getRecord<Photo>("photos", created.id, { fileUrls: true })).image?.url).toEqual(expect.any(String));
    expect((await listRecords<Photo>("photos", { file_urls: true })).records[0]?.image?.url).toEqual(expect.any(String));

    // null removes the file.
    expect((await updateRecord<Photo>("photos", created.id, { image: null })).image).toBeNull();
  });

  it("has no file size limit of its own", async () => {
    await createTable(PHOTOS);
    const huge = new Blob(["x"], { type: "video/mp4" });
    Object.defineProperty(huge, "size", { value: 5_100_000_000 });
    const created = await createRecord<Photo>("photos", { image: huge });
    expect(created.image?.size_bytes).toBe(5_100_000_000);
  });

  it("a ticket attaches once, only with bytes behind it, only to its own column", async () => {
    await createTable({
      table: "photos",
      columns: [
        { name: "image", type: "file" },
        { name: "cover", type: "file" },
      ],
    });
    const empty = await startUpload("photos", "image", "image/png");
    expect(empty).toEqual({
      upload_id: expect.stringMatching(/^[A-Za-z0-9]{22}$/),
      upload_url: expect.any(String),
      expires_at: expect.any(Number),
    });
    await expect(createRecord("photos", { image: { upload: empty.upload_id } })).rejects.toMatchObject(BAD);

    const ticket = await startUpload("photos", "image", "image/png");
    await putUpload(ticket, new Blob(["a"]), "image/png");
    await expect(createRecord("photos", { cover: { upload: ticket.upload_id } })).rejects.toMatchObject(BAD);
    // A refused attach leaves the upload in place.
    const row = await createRecord<Photo>("photos", { image: { upload: ticket.upload_id } });
    expect(row.image?.size_bytes).toBe(1);
    await expect(createRecord("photos", { image: { upload: ticket.upload_id } })).rejects.toMatchObject(BAD);
    await expect(createRecord("photos", { image: "a string" })).rejects.toMatchObject(BAD);
  });

  it("a refused PUT surfaces as upload_failed; upload/start refuses a column that is no file column", async () => {
    await createTable({ ...PHOTOS, columns: [...PHOTOS.columns, { name: "caption", type: "text" }] });
    const ticket = await startUpload("photos", "image", "image/png");
    await expect(putUpload(ticket, new Blob(["a"]), "image/jpeg")).rejects.toMatchObject({ code: "upload_failed" });
    await expect(startUpload("photos", "caption", "image/png")).rejects.toMatchObject(BAD);
    await expect(startUpload("photos", "image", "")).rejects.toMatchObject(BAD);
  });

  it("a visitor uploads only where files/upload/start admits them and gets a link only where files/download does", async () => {
    await createTable({
      ...PHOTOS,
      policies: {
        "records/list": [{ group: MOCK_ANON_GROUP, rows: "" }],
        "files/upload/start": [{ group: MOCK_ANON_GROUP, rows: "" }],
      },
    });
    await createRecord<Photo>("photos", { image: new Blob(["a"], { type: "image/png" }) });
    pilely().signOut();
    expect((await startUpload("photos", "image", "image/png")).upload_id).toEqual(expect.any(String));
    const [seen] = (await listRecords<Photo>("photos", { file_urls: true })).records;
    expect(seen?.image).toMatchObject({ size_bytes: 1 });
    expect(seen?.image).not.toHaveProperty("url");

    await pilely().signIn();
    await updateTable("photos", {
      policies: {
        "records/list": [{ group: MOCK_ANON_GROUP, rows: "" }],
        "files/download": [{ group: MOCK_ANON_GROUP, rows: "" }],
      },
    });
    pilely().signOut();
    expect((await listRecords<Photo>("photos", { file_urls: true })).records[0]?.image?.url).toEqual(expect.any(String));
    await expect(startUpload("photos", "image", "image/png")).rejects.toMatchObject(NOT_FOUND);
  });
});
