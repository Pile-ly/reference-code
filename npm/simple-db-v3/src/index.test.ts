import { afterEach, describe, expect, it, vi } from "vitest";
import { PilelyError } from "@pilely/core";
import type { PilelyClient } from "@pilely/core";
import * as publicApi from "./index.js";
import { CALLER_ID, DB_POLICY_KEYS, NIL_SUBMITTER_ID, conditionText } from "./index.js";
import type { SimpleDbV3ErrorCode } from "./index.js";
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
  startUpload,
  updateRecord,
  updateTable,
} from "./api.js";

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function stubWindow(fetchImpl: PilelyClient["fetch"], apex = "https://pilely.app"): void {
  const client: PilelyClient = {
    ready: Promise.resolve(true),
    isAppOrigin: () => true,
    apexOrigin: () => apex,
    authOrigin: () => "https://auth.pilely.app",
    user: () => null,
    claims: () => null,
    token: () => null,
    fetch: fetchImpl,
    appId: () => "app-1",
    signIn: vi.fn(),
    signOut: vi.fn(),
    takeReturnPath: () => null,
  };
  (globalThis as { window?: unknown }).window = { pilely: client };
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { window?: unknown }).window;
});

type FetchMock = ReturnType<typeof vi.fn>;

function urlOf(fetchImpl: FetchMock, call = 0): string {
  return String(fetchImpl.mock.calls[call]?.[0]);
}

function initOf(fetchImpl: FetchMock, call = 0): RequestInit {
  return fetchImpl.mock.calls[call]?.[1] as RequestInit;
}

function bodiesOf(fetchImpl: FetchMock): unknown[] {
  return fetchImpl.mock.calls.map((call) => JSON.parse((call[1] as RequestInit).body as string));
}

/** The 12 routes of the service, each with the wrapper function that calls
 *  it and the path under the service origin. */
const ROUTES: [string, () => Promise<unknown>, string][] = [
  ["listApps", () => listApps(), "/apps/list"],
  ["createApp", () => createApp(), "/apps/app-1/create"],
  ["deleteApp", () => deleteApp(), "/apps/app-1/delete"],
  ["createTable", () => createTable({ table: "todos", columns: [{ name: "title", type: "text" }] }), "/apps/app-1/tables/create"],
  ["listTables", () => listTables(), "/apps/app-1/tables/list"],
  ["updateTable", () => updateTable("todos", { indexes: [] }), "/apps/app-1/tables/todos/update"],
  ["createRecord", () => createRecord("todos", { title: "hi" }), "/apps/app-1/tables/todos/records/create"],
  ["listRecords", () => listRecords("todos"), "/apps/app-1/tables/todos/records/list"],
  ["getRecord", () => getRecord("todos", "rec-1"), "/apps/app-1/tables/todos/records/rec-1/get"],
  ["updateRecord", () => updateRecord("todos", "rec-1", { title: "hi" }), "/apps/app-1/tables/todos/records/rec-1/update"],
  ["deleteRecord", () => deleteRecord("todos", "rec-1"), "/apps/app-1/tables/todos/records/rec-1/delete"],
  ["startUpload", () => startUpload("todos", "photo", "image/png"), "/apps/app-1/tables/todos/files/photo/upload/start"],
];

describe("simple-db-v3: every route maps to the correct URL", () => {
  it("covers the service's 12 routes, each once", () => {
    expect(ROUTES).toHaveLength(12);
    expect(new Set(ROUTES.map(([, , path]) => path)).size).toBe(12);
  });

  it.each(ROUTES)("%s is a POST to its path on simple-db-v3.<apex>, asking for JSON", async (_name, run, path) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await run();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchImpl)).toBe(`https://simple-db-v3.pilely.app${path}`);
    expect(initOf(fetchImpl).method).toBe("POST");
    expect(initOf(fetchImpl).headers).toMatchObject({ accept: "application/json", "content-type": "application/json" });
  });

  it.each(ROUTES)("%s follows a self-hosted apex, never a baked-in pilely.app", async (_name, run, path) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl, "https://example.test");
    await run();
    expect(urlOf(fetchImpl)).toBe(`https://simple-db-v3.example.test${path}`);
  });

  it.each(ROUTES)("%s carries a challenge as the X-Pilely-Challenge header", async (name, _run, _path) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    const challenge = "an-answer";
    const withChallenge: Record<string, () => Promise<unknown>> = {
      listApps: () => listApps({}, { challenge }),
      createApp: () => createApp({ challenge }),
      deleteApp: () => deleteApp({ challenge }),
      createTable: () => createTable({ table: "todos", columns: [{ name: "title", type: "text" }] }, { challenge }),
      listTables: () => listTables({}, { challenge }),
      updateTable: () => updateTable("todos", { indexes: [] }, { challenge }),
      createRecord: () => createRecord("todos", {}, { challenge }),
      listRecords: () => listRecords("todos", {}, { challenge }),
      getRecord: () => getRecord("todos", "rec-1", { challenge }),
      updateRecord: () => updateRecord("todos", "rec-1", { title: "x" }, { challenge }),
      deleteRecord: () => deleteRecord("todos", "rec-1", { challenge }),
      startUpload: () => startUpload("todos", "photo", "image/png", { challenge }),
    };
    await withChallenge[name]?.();
    expect(initOf(fetchImpl).headers).toMatchObject({ "x-pilely-challenge": "an-answer" });
  });
});

describe("the public surface", () => {
  it("exports the hooks, the constants and conditionText, and no per-route function", () => {
    expect(Object.keys(publicApi).sort()).toEqual(
      [
        "CALLER_ID",
        "DB_POLICY_KEYS",
        "NIL_SUBMITTER_ID",
        "conditionText",
        "useCreateDbApp",
        "useCreateRecord",
        "useCreateTable",
        "useDbApps",
        "useDeleteDbApp",
        "useDeleteRecord",
        "useRecord",
        "useRecordCount",
        "useRecords",
        "useTables",
        "useUpdateRecord",
        "useUpdateTable",
      ].sort(),
    );
  });

  it("states the service's literals", () => {
    expect(CALLER_ID).toBe(":caller_id");
    expect(NIL_SUBMITTER_ID).toBe("00000000-0000-0000-0000-000000000000");
    expect(DB_POLICY_KEYS).toEqual([
      "records/list",
      "records/get",
      "records/create",
      "records/update",
      "records/delete",
      "files/upload/start",
      "files/download",
    ]);
  });

  it("conditionText quotes a value and doubles the quotes inside it", () => {
    expect(conditionText("open")).toBe("'open'");
    expect(conditionText("it's ' two")).toBe("'it''s '' two'");
    expect(conditionText("")).toBe("''");
  });

  it("the error union names the node timeout codes and none of the removed ones", () => {
    const codes: SimpleDbV3ErrorCode[] = ["query_timeout", "write_busy", "node_unavailable", "no_node"];
    expect(codes).toHaveLength(4);
    // @ts-expect-error the service never answers file_too_large
    const tooLarge: SimpleDbV3ErrorCode = "file_too_large";
    // @ts-expect-error new-row email is not part of simple-db-v3
    const notReady: SimpleDbV3ErrorCode = "email_not_ready";
    // @ts-expect-error new-row email is not part of simple-db-v3
    const unavailable: SimpleDbV3ErrorCode = "email_check_unavailable";
    expect([tooLarge, notReady, unavailable]).toHaveLength(3);
  });
});

describe("the database", () => {
  it("listApps sends the page params and renames next_cursor", async () => {
    const app = { app_id: "app-1", owner_handle: "ann", created_time_stamp: 5 };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, apps: [app], next_cursor: "c1" }));
    stubWindow(fetchImpl);
    expect(await listApps({ limit: 1 })).toEqual({ apps: [app], nextCursor: "c1" });
    expect(bodiesOf(fetchImpl)).toEqual([{ limit: 1 }]);
  });

  it("createApp sends an empty body and answers the app", async () => {
    const app = { app_id: "app-1", owner_handle: "ann", created_time_stamp: 5 };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, app }));
    stubWindow(fetchImpl);
    expect(await createApp()).toEqual(app);
    expect(bodiesOf(fetchImpl)).toEqual([{}]);
  });

  it("deleteApp omits pile_row_exists by default, sends it when given, and answers the app id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, app_id: "app-1" }));
    stubWindow(fetchImpl);
    expect(await deleteApp()).toBe("app-1");
    await deleteApp({ pile_row_exists: false });
    expect(bodiesOf(fetchImpl)).toEqual([{}, { pile_row_exists: false }]);
  });
});

describe("tables", () => {
  const table = {
    name: "todos",
    columns: [{ name: "title", type: "text" }],
    policies: {},
    deny_group: null,
    indexes: ["title"],
    created_at_ms: 7,
  };

  it("createTable sends the body as given and answers the table object", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, table }));
    stubWindow(fetchImpl);
    const body = {
      table: "todos",
      columns: [{ name: "title", type: "text" as const }, { name: "done", type: "boolean" as const, default: false }],
      policies: { "records/list": [{ group: "g1", rows: `_submitter_user_id = ${CALLER_ID}` }] },
      deny_group: null,
      indexes: ["title"],
    };
    expect(await createTable(body)).toEqual(table);
    expect(bodiesOf(fetchImpl)).toEqual([body]);
    expect(JSON.stringify(bodiesOf(fetchImpl))).not.toContain("new_row_email");
  });

  it("listTables renames next_cursor", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, tables: [table], next_cursor: null }));
    stubWindow(fetchImpl);
    expect(await listTables({ cursor: "c0" })).toEqual({ tables: [table], nextCursor: null });
    expect(bodiesOf(fetchImpl)).toEqual([{ cursor: "c0" }]);
  });

  it("updateTable sends only the settings given, on the one update route", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, table }));
    stubWindow(fetchImpl);
    expect(await updateTable("todos", { deny_group: null })).toEqual(table);
    await updateTable("todos", { add_columns: [{ name: "priority", type: "integer", default: 0 }], indexes: ["priority"] });
    expect(bodiesOf(fetchImpl)).toEqual([
      { deny_group: null },
      { add_columns: [{ name: "priority", type: "integer", default: 0 }], indexes: ["priority"] },
    ]);
    expect(urlOf(fetchImpl, 1)).toBe("https://simple-db-v3.pilely.app/apps/app-1/tables/todos/update");
  });
});

describe("records", () => {
  const record = { id: "rec-1", title: "hi", _created_at_ms: 1, _updated_at_ms: 1, _version: 1, _key: null };

  it("createRecord nests the columns under fields and sends key only when given", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, record }));
    stubWindow(fetchImpl);
    expect(await createRecord("todos", { title: "hi" })).toEqual(record);
    await createRecord("todos", {}, { key: "profile" });
    expect(bodiesOf(fetchImpl)).toEqual([{ fields: { title: "hi" } }, { fields: {}, key: "profile" }]);
  });

  it("listRecords sends where as text and sort as { by, dir }, and answers the page", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, records: [record], next_cursor: "c1" }));
    stubWindow(fetchImpl);
    const page = await listRecords("todos", {
      where: "done = FALSE AND position >= 10",
      sort: { by: "position", dir: "asc" },
      limit: 50,
      file_urls: true,
    });
    expect(page).toEqual({ records: [record], next_cursor: "c1" });
    expect(bodiesOf(fetchImpl)).toEqual([
      { where: "done = FALSE AND position >= 10", sort: { by: "position", dir: "asc" }, limit: 50, file_urls: true },
    ]);
  });

  it("listAllRecords walks the cursor to the end at the largest page size", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, records: [record], next_cursor: "c1" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, records: [{ ...record, id: "rec-2" }], next_cursor: null }));
    stubWindow(fetchImpl);
    const all = await listAllRecords("todos", { where: "done = FALSE" });
    expect(all.map((r) => r.id)).toEqual(["rec-1", "rec-2"]);
    expect(bodiesOf(fetchImpl)).toEqual([
      { limit: 100, where: "done = FALSE" },
      { limit: 100, where: "done = FALSE", cursor: "c1" },
    ]);
  });

  it("countRecords asks for count: true and answers the number from one call", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, count: 1234 }));
    stubWindow(fetchImpl);
    expect(await countRecords("todos", { where: "done = TRUE" })).toBe(1234);
    expect(await countRecords("todos")).toBe(1234);
    expect(bodiesOf(fetchImpl)).toEqual([{ where: "done = TRUE", count: true }, { count: true }]);
  });

  it("getRecord sends file_urls only when asked", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, record }));
    stubWindow(fetchImpl);
    expect(await getRecord("todos", "rec-1")).toEqual(record);
    await getRecord("todos", "rec-1", { fileUrls: true });
    expect(bodiesOf(fetchImpl)).toEqual([{}, { file_urls: true }]);
  });

  it("updateRecord sends fields, inc, if_version and if (a condition, as text), each only when given", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, record }));
    stubWindow(fetchImpl);
    await updateRecord("todos", "rec-1", { done: true });
    await updateRecord("todos", "rec-1", { done: true }, { inc: { position: 1 }, ifVersion: 3, if: "slot_holder IS NULL" });
    await updateRecord("todos", "rec-1", {}, { inc: { position: 1 } });
    expect(bodiesOf(fetchImpl)).toEqual([
      { fields: { done: true } },
      { fields: { done: true }, inc: { position: 1 }, if_version: 3, if: "slot_holder IS NULL" },
      { fields: {}, inc: { position: 1 } },
    ]);
  });

  it("deleteRecord answers the deleted id and sends if_version only when given", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, deleted: "rec-1" }));
    stubWindow(fetchImpl);
    expect(await deleteRecord("todos", "rec-1")).toBe("rec-1");
    await deleteRecord("todos", "rec-1", { ifVersion: 4 });
    expect(bodiesOf(fetchImpl)).toEqual([{}, { if_version: 4 }]);
  });
});

describe("refusals", () => {
  const cases: [number, SimpleDbV3ErrorCode][] = [
    [500, "query_timeout"],
    [503, "write_busy"],
    [503, "node_unavailable"],
    [503, "no_node"],
    [402, "storage_exceeded"],
    [402, "storage_over_quota"],
    [404, "not_found"],
    [409, "table_exists"],
    [429, "rate_limited"],
  ];

  it.each(cases)("a %i %s envelope is a PilelyError with that status and code", async (status, code) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, { ok: false, code, reason: "why" }));
    stubWindow(fetchImpl);
    const attempt = listRecords("todos");
    await expect(attempt).rejects.toBeInstanceOf(PilelyError);
    await expect(attempt).rejects.toMatchObject({ status, code, reason: "why" });
  });

  it("key_exists carries the existing row's id and version_conflict the current version", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(409, { ok: false, code: "key_exists", reason: "r", id: "rec-9" }))
      .mockResolvedValueOnce(jsonResponse(409, { ok: false, code: "version_conflict", reason: "r", current_version: 7 }));
    stubWindow(fetchImpl);
    await expect(createRecord("todos", {}, { key: "k" })).rejects.toMatchObject({ code: "key_exists", id: "rec-9" });
    await expect(updateRecord("todos", "rec-1", { a: 1 }, { ifVersion: 2 })).rejects.toMatchObject({
      code: "version_conflict",
      currentVersion: 7,
    });
  });
});

describe("file uploads", () => {
  const ticket = { upload_id: "Qm8xT2abcdEFGH12345678", upload_url: "https://files.example/put?sig=1", expires_at: 99 };
  const record = { id: "rec-1", photo: { file_id: "f1", content_type: "image/png", size_bytes: 4 } };

  function serviceFetch(): FetchMock {
    return vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/upload/start")
        ? jsonResponse(200, { ok: true, ...ticket })
        : jsonResponse(200, { ok: true, record }),
    );
  }

  it("a File field runs upload/start, a credential-free PUT to the link, then the create that attaches it", async () => {
    const fetchImpl = serviceFetch();
    stubWindow(fetchImpl);
    const storageFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", storageFetch);
    const file = new File(["png!"], "cat.png", { type: "image/png" });

    expect(await createRecord("todos", { title: "cat", photo: file })).toEqual(record);

    expect(urlOf(fetchImpl, 0)).toBe("https://simple-db-v3.pilely.app/apps/app-1/tables/todos/files/photo/upload/start");
    expect(urlOf(fetchImpl, 1)).toBe("https://simple-db-v3.pilely.app/apps/app-1/tables/todos/records/create");
    expect(bodiesOf(fetchImpl)).toEqual([
      { content_type: "image/png" },
      { fields: { title: "cat", photo: { upload: ticket.upload_id } } },
    ]);
    expect(storageFetch).toHaveBeenCalledTimes(1);
    expect(storageFetch.mock.calls[0]?.[0]).toBe(ticket.upload_url);
    expect(storageFetch.mock.calls[0]?.[1]).toEqual({
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: file,
      credentials: "omit",
    });
  });

  it("updateRecord uploads a Blob with no type as application/octet-stream and leaves null alone", async () => {
    const fetchImpl = serviceFetch();
    stubWindow(fetchImpl);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    await updateRecord("todos", "rec-1", { photo: new Blob(["x"]), cover: null });
    expect(bodiesOf(fetchImpl)).toEqual([
      { content_type: "application/octet-stream" },
      { fields: { photo: { upload: ticket.upload_id }, cover: null } },
    ]);
  });

  it("checks no file size itself: a file over 5,000,000,000 bytes goes to upload/start and the PUT", async () => {
    const fetchImpl = serviceFetch();
    stubWindow(fetchImpl);
    const storageFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", storageFetch);
    const huge = new Blob(["x"], { type: "video/mp4" });
    Object.defineProperty(huge, "size", { value: 5_100_000_000 });
    await createRecord("todos", { photo: huge });
    expect(storageFetch).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("a PUT file storage refuses surfaces to the caller with file storage's status, and no record is written", async () => {
    const fetchImpl = serviceFetch();
    stubWindow(fetchImpl);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }));
    const attempt = createRecord("todos", { photo: new Blob(["x"], { type: "image/png" }) });
    await expect(attempt).rejects.toBeInstanceOf(PilelyError);
    await expect(attempt).rejects.toMatchObject({ status: 400, code: "upload_failed" });
    expect(fetchImpl.mock.calls.every((call) => String(call[0]).endsWith("/upload/start"))).toBe(true);
  });

  it("a PUT that never reaches file storage (network or CORS) is upload_failed with status 0", async () => {
    const fetchImpl = serviceFetch();
    stubWindow(fetchImpl);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(createRecord("todos", { photo: new Blob(["x"]) })).rejects.toMatchObject({
      status: 0,
      code: "upload_failed",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("the challenge rides upload/start and the write, never the PUT", async () => {
    const fetchImpl = serviceFetch();
    stubWindow(fetchImpl);
    const storageFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", storageFetch);
    const challenge = vi.fn(async () => "fresh");
    await createRecord("todos", { photo: new Blob(["x"]) }, { challenge });
    expect(challenge).toHaveBeenCalledTimes(2);
    expect(initOf(fetchImpl, 0).headers).toMatchObject({ "x-pilely-challenge": "fresh" });
    expect(initOf(fetchImpl, 1).headers).toMatchObject({ "x-pilely-challenge": "fresh" });
    expect(JSON.stringify(storageFetch.mock.calls[0]?.[1])).not.toContain("fresh");
  });
});
