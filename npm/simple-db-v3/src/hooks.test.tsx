// @vitest-environment jsdom
import { PilelyError, PilelyProvider } from "@pilely/core";
import type { PilelyClient, PilelyUser } from "@pilely/core";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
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
} from "./index.js";
import type { DbFile, DbRecord } from "./index.js";

interface Todo extends DbRecord {
  title: string | null;
  position: number | null;
  photo: DbFile | null;
}

type Row = Record<string, unknown> & { id: string };

interface Reply {
  status: number;
  body?: unknown;
}

const ALICE: PilelyUser = { id: "u-alice", handle: "alice", app: "app-1" };
const TABLE = { name: "todos", columns: [], policies: {}, deny_group: null, indexes: [], created_at_ms: 1 };

function respond(reply: Reply): Response {
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    json: async () => {
      if (reply.body === undefined) throw new Error("no body");
      return reply.body;
    },
  } as unknown as Response;
}

/** A small in-memory simple-db-v3 behind `window.pilely.fetch`. */
class FakeDb {
  rows: Row[] = [];
  requests: { url: string; path: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  /** When set and it answers, its reply replaces the in-memory handler's. */
  override: ((path: string, body: Record<string, unknown>) => Reply | null) | null = null;
  private nextId = 0;

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/apps\/app-1/, "");
    const body = (init?.body ? JSON.parse(init.body as string) : {}) as Record<string, unknown>;
    this.requests.push({ url: String(input), path, body, headers: (init?.headers ?? {}) as Record<string, string> });
    return respond(this.override?.(path, body) ?? this.handle(path, body));
  });

  count(fragment: string): number {
    return this.requests.filter((r) => r.path.endsWith(fragment)).length;
  }

  private handle(path: string, body: Record<string, unknown>): Reply {
    if (path === "/apps/list") return { status: 200, body: { ok: true, apps: [{ app_id: "app-1" }], next_cursor: null } };
    if (path === "/create") return { status: 200, body: { ok: true, app: { app_id: "app-1" } } };
    if (path === "/delete") return { status: 200, body: { ok: true, app_id: "app-1" } };
    if (path === "/tables/list") return { status: 200, body: { ok: true, tables: [TABLE], next_cursor: null } };
    if (path === "/tables/create" || path === "/tables/todos/update") return { status: 200, body: { ok: true, table: TABLE } };
    if (path === "/tables/todos/files/photo/upload/start") {
      return { status: 200, body: { ok: true, upload_id: "up-1", upload_url: "https://files.example/put", expires_at: 9 } };
    }
    if (path === "/tables/todos/records/list") {
      if (body.count === true) return { status: 200, body: { ok: true, count: this.rows.length } };
      const limit = (body.limit as number | undefined) ?? 50;
      const start = body.cursor ? Number(body.cursor) : 0;
      const page = this.rows.slice(start, start + limit);
      const next = start + limit < this.rows.length ? String(start + limit) : null;
      return { status: 200, body: { ok: true, records: page, next_cursor: next } };
    }
    if (path === "/tables/todos/records/create") {
      this.nextId += 1;
      const row = { id: `rec-${this.nextId}`, ...(body.fields as Record<string, unknown>) };
      this.rows.push(row);
      return { status: 200, body: { ok: true, record: row } };
    }
    const match = /^\/tables\/todos\/records\/([^/]+)\/(get|update|delete)$/.exec(path);
    const row = this.rows.find((r) => r.id === match?.[1]);
    if (!match || !row) return { status: 404, body: { ok: false, code: "not_found", reason: "not found" } };
    if (match[2] === "update") Object.assign(row, body.fields);
    if (match[2] === "delete") {
      this.rows = this.rows.filter((r) => r !== row);
      return { status: 200, body: { ok: true, deleted: row.id } };
    }
    return { status: 200, body: { ok: true, record: { ...row } } };
  }
}

let db: FakeDb;
let queryClient: QueryClient;
let resolveReady: (value: boolean) => void;
let globalFetchSpy: ReturnType<typeof vi.fn>;

function install(options: { readyNow?: boolean } = {}): void {
  const ready =
    options.readyNow === false
      ? new Promise<boolean>((resolve) => (resolveReady = resolve))
      : Promise.resolve(false);
  const client: PilelyClient = {
    ready,
    isAppOrigin: () => true,
    apexOrigin: () => "https://pilely.app",
    authOrigin: () => "https://auth.pilely.app",
    user: () => ALICE,
    claims: () => null,
    token: () => null,
    fetch: db.fetch,
    appId: () => "app-1",
    signIn: vi.fn(),
    signOut: vi.fn(),
    takeReturnPath: () => null,
  };
  window.pilely = client;
}

beforeEach(() => {
  db = new FakeDb();
  queryClient = new QueryClient();
  globalFetchSpy = vi.fn();
  vi.stubGlobal("fetch", globalFetchSpy);
  install();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.pilely;
});

function wrapper({ children }: { children: ReactNode }): ReactNode {
  return <PilelyProvider queryClient={queryClient}>{children}</PilelyProvider>;
}

function ids(rows: { id: string }[] | undefined): string[] {
  return (rows ?? []).map((r) => r.id);
}

function keysUnder(...prefix: unknown[]): unknown[][] {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: prefix })
    .map((query) => [...query.queryKey]);
}

describe("ready gate", () => {
  it("makes zero requests before ready, then exactly one, to the simple-db-v3 host", async () => {
    install({ readyNow: false });
    const { result } = renderHook(() => useRecords<Todo>("todos"), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(db.fetch).toHaveBeenCalledTimes(0);
    await act(async () => resolveReady(false));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(db.fetch).toHaveBeenCalledTimes(1);
    expect(db.requests[0]?.url).toBe("https://simple-db-v3.pilely.app/apps/app-1/tables/todos/records/list");
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it("an undefined id disables useRecord", async () => {
    const { result } = renderHook(() => useRecord<Todo>("todos", undefined), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.fetchStatus).toBe("idle");
    expect(db.fetch).toHaveBeenCalledTimes(0);
  });
});

describe("reads", () => {
  it("useRecords flattens pages, walks the cursor, and sends where, sort and file_urls", async () => {
    db.rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const options = { where: "done = FALSE", sort: { by: "position", dir: "asc" as const }, limit: 2, fileUrls: true };
    const { result } = renderHook(() => useRecords<Todo>("todos", options), { wrapper });
    await waitFor(() => expect(ids(result.current.data)).toEqual(["a", "b"]));
    expect(result.current.hasNextPage).toBe(true);
    expect(db.requests[0]?.body).toEqual({
      where: "done = FALSE",
      sort: { by: "position", dir: "asc" },
      limit: 2,
      file_urls: true,
    });
    await act(() => result.current.fetchNextPage());
    await waitFor(() => expect(ids(result.current.data)).toEqual(["a", "b", "c"]));
    expect(result.current.hasNextPage).toBe(false);
    expect(db.requests[1]?.body).toMatchObject({ cursor: "2" });
    expect(keysUnder("pilely", "simple-db-v3")).toEqual([
      [
        "pilely",
        "simple-db-v3",
        "records",
        "todos",
        "list",
        { where: "done = FALSE", sort: { by: "position", dir: "asc" }, limit: 2, file_urls: true, count: undefined },
      ],
    ]);
  });

  it("two lists differing only in where never share a cache entry", async () => {
    db.rows = [{ id: "a" }];
    renderHook(() => ({ open: useRecords<Todo>("todos", { where: "done = FALSE" }), all: useRecords<Todo>("todos") }), {
      wrapper,
    });
    await waitFor(() => expect(db.count("/records/list")).toBe(2));
    expect(keysUnder("pilely", "simple-db-v3", "records", "todos", "list")).toHaveLength(2);
  });

  it("useRecordCount answers the number from one call", async () => {
    db.rows = [{ id: "a" }, { id: "b" }];
    const { result } = renderHook(() => useRecordCount("todos", { where: "done = FALSE" }), { wrapper });
    await waitFor(() => expect(result.current.data).toBe(2));
    expect(db.requests).toHaveLength(1);
    expect(db.requests[0]?.body).toEqual({ where: "done = FALSE", count: true });
  });

  it("useRecord reads one record; with fileUrls it has its own cache entry", async () => {
    db.rows = [{ id: "a", title: "hi" }];
    const { result } = renderHook(
      () => ({ plain: useRecord<Todo>("todos", "a"), linked: useRecord<Todo>("todos", "a", { fileUrls: true }) }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.linked.data?.title).toBe("hi"));
    await waitFor(() => expect(result.current.plain.data?.title).toBe("hi"));
    expect(db.requests.map((r) => r.body)).toEqual(expect.arrayContaining([{}, { file_urls: true }]));
    expect(keysUnder("pilely", "simple-db-v3", "records", "todos", "get", "a")).toHaveLength(2);
  });

  it("useTables and useDbApps answer one page each", async () => {
    const { result } = renderHook(() => ({ tables: useTables({ limit: 10 }), apps: useDbApps() }), { wrapper });
    await waitFor(() => expect(result.current.tables.data).toEqual({ tables: [TABLE], nextCursor: null }));
    await waitFor(() => expect(result.current.apps.data).toEqual({ apps: [{ app_id: "app-1" }], nextCursor: null }));
    expect(db.requests.find((r) => r.path === "/tables/list")?.body).toEqual({ limit: 10 });
    expect(keysUnder("pilely", "simple-db-v3", "tables")).toEqual([
      ["pilely", "simple-db-v3", "tables", { limit: 10, cursor: undefined }],
    ]);
    expect(keysUnder("pilely", "simple-db-v3", "apps")).toEqual([
      ["pilely", "simple-db-v3", "apps", { limit: undefined, cursor: undefined }],
    ]);
  });

  it("a 4xx is never retried and lands in error as a PilelyError", async () => {
    db.override = () => ({ status: 404, body: { ok: false, code: "not_found", reason: "not found" } });
    const { result } = renderHook(() => useRecords<Todo>("todos"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(PilelyError);
    expect(result.current.error).toMatchObject({ status: 404, code: "not_found" });
    expect(db.fetch).toHaveBeenCalledTimes(1);
  });

  it("a 500 query_timeout read is sent once and never retried, while a 503 write_busy read is", async () => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    db.override = () => ({ status: 500, body: { ok: false, code: "query_timeout", reason: "narrow the query" } });
    const timedOut = renderHook(() => ({ list: useRecords<Todo>("todos"), count: useRecordCount("todos") }), {
      wrapper,
    });
    await waitFor(() => expect(timedOut.result.current.list.isError && timedOut.result.current.count.isError).toBe(true));
    expect(timedOut.result.current.list.error).toBeInstanceOf(PilelyError);
    expect(timedOut.result.current.list.error).toMatchObject({ status: 500, code: "query_timeout" });
    expect(timedOut.result.current.count.error).toMatchObject({ status: 500, code: "query_timeout" });
    expect(db.fetch).toHaveBeenCalledTimes(2);
    timedOut.unmount();

    db.requests = [];
    db.fetch.mockClear();
    let busy = 1;
    db.override = (path) =>
      path.endsWith("/tables/list") && busy-- > 0 ? { status: 503, body: { ok: false, code: "write_busy", reason: "retry" } } : null;
    const retried = renderHook(() => useTables(), { wrapper });
    await waitFor(() => expect(retried.result.current.isSuccess).toBe(true));
    expect(db.count("/tables/list")).toBe(2);
  });

  it("every request of a hook carries its challenge", async () => {
    db.rows = [{ id: "a" }];
    const challenge = vi.fn(async () => "fresh");
    const { result } = renderHook(() => useRecords<Todo>("todos", { challenge }), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(db.requests[0]?.headers).toMatchObject({ "x-pilely-challenge": "fresh" });
  });
});

describe("writes refresh the reads they change", () => {
  it("a record write refreshes the table's lists, counts and single reads, once the service answered", async () => {
    db.rows = [{ id: "a", title: "one" }];
    const { result } = renderHook(
      () => ({
        list: useRecords<Todo>("todos"),
        count: useRecordCount("todos"),
        one: useRecord<Todo>("todos", "a"),
        tables: useTables(),
        create: useCreateRecord<Todo>("todos"),
        update: useUpdateRecord<Todo>("todos"),
        remove: useDeleteRecord("todos"),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.count.data).toBe(1));
    await waitFor(() => expect(result.current.tables.isSuccess).toBe(true));

    const created = await act(() => result.current.create.mutateAsync({ title: "two" }));
    expect(created.id).toBe("rec-1");
    await waitFor(() => expect(ids(result.current.list.data)).toEqual(["a", "rec-1"]));
    await waitFor(() => expect(result.current.count.data).toBe(2));

    await act(() =>
      result.current.update.mutateAsync({ id: "a", patch: { title: "edited" }, inc: { position: 1 }, ifVersion: 1, if: "position IS NULL" }),
    );
    expect(db.requests.find((r) => r.path.endsWith("/a/update"))?.body).toEqual({
      fields: { title: "edited" },
      inc: { position: 1 },
      if_version: 1,
      if: "position IS NULL",
    });
    await waitFor(() => expect(result.current.one.data?.title).toBe("edited"));

    expect(await act(() => result.current.remove.mutateAsync({ id: "rec-1", ifVersion: 1 }))).toBe("rec-1");
    expect(db.requests.find((r) => r.path.endsWith("/rec-1/delete"))?.body).toEqual({ if_version: 1 });
    await waitFor(() => expect(ids(result.current.list.data)).toEqual(["a"]));
    expect(await act(() => result.current.remove.mutateAsync("a"))).toBe("a");
    await waitFor(() => expect(result.current.count.data).toBe(0));

    // Record writes never refetch the tables.
    expect(db.count("/tables/list")).toBe(1);
  });

  it("useCreateRecord sends its key, fixed or derived from the fields", async () => {
    const { result } = renderHook(
      () => ({
        fixed: useCreateRecord<Todo>("todos", { key: "profile" }),
        derived: useCreateRecord<Todo>("todos", { key: (fields) => (fields.title ? `t:${fields.title}` : undefined) }),
      }),
      { wrapper },
    );
    await act(() => result.current.fixed.mutateAsync({ title: "a" }));
    await act(() => result.current.derived.mutateAsync({ title: "b" }));
    await act(() => result.current.derived.mutateAsync({ position: 1 }));
    expect(db.requests.map((r) => r.body)).toEqual([
      { fields: { title: "a" }, key: "profile" },
      { fields: { title: "b" }, key: "t:b" },
      { fields: { position: 1 } },
    ]);
  });

  it("a File field is uploaded in the same call: upload/start, the PUT, then the write", async () => {
    globalFetchSpy.mockResolvedValue({ ok: true, status: 200 });
    const { result } = renderHook(() => useCreateRecord<Todo>("todos"), { wrapper });
    const file = new File(["png!"], "cat.png", { type: "image/png" });
    await act(() => result.current.mutateAsync({ title: "cat", photo: file }));
    expect(db.requests.map((r) => r.path)).toEqual(["/tables/todos/files/photo/upload/start", "/tables/todos/records/create"]);
    expect(db.requests[1]?.body).toEqual({ fields: { title: "cat", photo: { upload: "up-1" } } });
    expect(globalFetchSpy).toHaveBeenCalledTimes(1);
    expect(globalFetchSpy.mock.calls[0]?.[0]).toBe("https://files.example/put");
  });

  it("a refused write changes nothing and leaves the PilelyError in error", async () => {
    db.rows = [{ id: "a" }];
    const { result } = renderHook(() => ({ list: useRecords<Todo>("todos"), create: useCreateRecord<Todo>("todos") }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    db.override = (path) =>
      path.endsWith("/records/create") ? { status: 503, body: { ok: false, code: "write_busy", reason: "retry" } } : null;
    await act(async () => {
      await result.current.create.mutateAsync({ title: "x" }).catch(() => undefined);
    });
    await waitFor(() => expect(result.current.create.isError).toBe(true));
    expect(result.current.create.error).toMatchObject({ status: 503, code: "write_busy" });
    expect(db.count("/records/list")).toBe(1);
    expect(ids(result.current.list.data)).toEqual(["a"]);
  });

  it("useCreateTable refreshes the tables; useUpdateTable the tables and that table's records", async () => {
    const { result } = renderHook(
      () => ({
        tables: useTables(),
        list: useRecords<Todo>("todos"),
        create: useCreateTable(),
        update: useUpdateTable(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.tables.isSuccess && result.current.list.isSuccess).toBe(true));

    await act(() => result.current.create.mutateAsync({ table: "todos", columns: [{ name: "title", type: "text" }] }));
    await waitFor(() => expect(db.count("/tables/list")).toBe(2));
    expect(db.count("/records/list")).toBe(1);

    await act(() => result.current.update.mutateAsync({ table: "todos", deny_group: null, indexes: ["title"] }));
    expect(db.requests.find((r) => r.path === "/tables/todos/update")?.body).toEqual({ deny_group: null, indexes: ["title"] });
    await waitFor(() => expect(db.count("/tables/list")).toBe(3));
    await waitFor(() => expect(db.count("/records/list")).toBe(2));
  });

  it("useCreateDbApp refreshes the apps; useDeleteDbApp every query of this package", async () => {
    const { result } = renderHook(
      () => ({
        apps: useDbApps(),
        tables: useTables(),
        list: useRecords<Todo>("todos"),
        create: useCreateDbApp(),
        remove: useDeleteDbApp(),
      }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.apps.isSuccess && result.current.tables.isSuccess && result.current.list.isSuccess).toBe(true),
    );
    await act(() => result.current.create.mutateAsync());
    await waitFor(() => expect(db.count("/apps/list")).toBe(2));
    expect(db.count("/tables/list")).toBe(1);

    expect(await act(() => result.current.remove.mutateAsync())).toBe("app-1");
    expect(db.requests.find((r) => r.path === "/delete")?.body).toEqual({});
    await waitFor(() => expect(db.count("/apps/list")).toBe(3));
    await waitFor(() => expect(db.count("/tables/list")).toBe(2));
    await waitFor(() => expect(db.count("/records/list")).toBe(2));
  });
});
