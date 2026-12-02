import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, collectPages } from "./call.js";
import { PilelyError } from "./error.js";
import type { PilelyClient } from "./types.js";

function jsonResponse(status: number, body: unknown | null): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === null) throw new Error("no body");
      return body;
    },
  } as unknown as Response;
}

function stubWindow(fetchImpl: PilelyClient["fetch"], readyPromise?: Promise<boolean>): void {
  const client: PilelyClient = {
    ready: readyPromise ?? Promise.resolve(true),
    isAppOrigin: () => true,
    apexOrigin: () => "https://pilely.app",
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

let globalFetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  globalFetchSpy = vi.fn();
  (globalThis as { fetch?: unknown }).fetch = globalFetchSpy;
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { fetch?: unknown }).fetch;
});

describe("call", () => {
  it("normalizes a bare bodiless 404 into a PilelyError", async () => {
    stubWindow(vi.fn().mockResolvedValue(jsonResponse(404, null)));
    await expect(call({ service: "simple-db", path: "/x" })).rejects.toMatchObject({
      status: 404,
      code: null,
      reason: "simple-db answered 404",
    });
    await expect(call({ service: "simple-db", path: "/x" })).rejects.toBeInstanceOf(PilelyError);
  });

  it("normalizes an {ok:false, code, reason} envelope into a PilelyError", async () => {
    stubWindow(
      vi.fn().mockResolvedValue(
        jsonResponse(403, { ok: false, code: "not_a_member", reason: "not a group member" }),
      ),
    );
    await expect(call({ service: "simple-group", path: "/x" })).rejects.toMatchObject({
      status: 403,
      code: "not_a_member",
      reason: "not a group member",
    });
  });

  it("keeps a 409's id and current_version, and leaves both undefined on every other refusal", async () => {
    stubWindow(
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(409, { ok: false, code: "key_exists", reason: "exists", id: "row-1" }),
        )
        .mockResolvedValueOnce(
          jsonResponse(409, { ok: false, code: "version_conflict", reason: "stale", current_version: 4 }),
        )
        .mockResolvedValueOnce(jsonResponse(409, { ok: false, code: "condition_failed", reason: "no" }))
        .mockResolvedValueOnce(jsonResponse(404, null)),
    );
    const keyExists = await call({ service: "simple-db", path: "/x" }).catch((e: unknown) => e);
    expect(keyExists).toBeInstanceOf(PilelyError);
    expect(keyExists).toMatchObject({ status: 409, code: "key_exists", id: "row-1", currentVersion: undefined });
    await expect(call({ service: "simple-db", path: "/x" })).rejects.toMatchObject({
      status: 409,
      code: "version_conflict",
      id: undefined,
      currentVersion: 4,
    });
    await expect(call({ service: "simple-db", path: "/x" })).rejects.toMatchObject({
      code: "condition_failed",
      id: undefined,
      currentVersion: undefined,
    });
    await expect(call({ service: "simple-db", path: "/x" })).rejects.toMatchObject({
      status: 404,
      code: null,
      id: undefined,
      currentVersion: undefined,
    });
  });

  it("drops an id or current_version of the wrong type", async () => {
    stubWindow(
      vi.fn().mockResolvedValue(
        jsonResponse(409, { ok: false, code: "version_conflict", reason: "x", id: 7, current_version: "4" }),
      ),
    );
    const error = (await call({ service: "simple-db", path: "/x" }).catch((e: unknown) => e)) as PilelyError;
    expect(error.id).toBeUndefined();
    expect(error.currentVersion).toBeUndefined();
  });

  it("keeps the three-argument constructor", () => {
    const error = new PilelyError(400, "bad_request", "nope");
    expect(error).toMatchObject({ status: 400, code: "bad_request", reason: "nope", message: "nope" });
    expect(error.id).toBeUndefined();
    expect(error.currentVersion).toBeUndefined();
  });

  it("sets content-type application/json on the JSON path", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await call({ service: "simple-db", path: "/x", body: { a: 1 } });
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });

  it("sets no content-type on the FormData path", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    const form = new FormData();
    await call({ service: "simple-db", path: "/upload", form });
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)["content-type"]).toBeUndefined();
    expect(init.body).toBe(form);
  });

  it("awaits pilely.ready before invoking pilely.fetch", async () => {
    let resolveReady!: (v: boolean) => void;
    const readyPromise = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl, readyPromise);

    const pending = call({ service: "simple-db", path: "/x" });
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchImpl).not.toHaveBeenCalled();

    resolveReady(true);
    await pending;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends no x-pilely-challenge header without a challenge, or with an undefined or empty one", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await call({ service: "simple-db", path: "/x" });
    await call({ service: "simple-db", path: "/x", challenge: undefined });
    await call({ service: "simple-db", path: "/x", challenge: "" });
    await call({ service: "simple-db", path: "/x", challenge: () => undefined });
    for (const [, init] of fetchImpl.mock.calls as [string, RequestInit][]) {
      expect(Object.keys(init.headers as Record<string, string>)).not.toContain("x-pilely-challenge");
    }
  });

  it("sends a string challenge as the x-pilely-challenge header, on JSON and FormData calls", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await call({ service: "simple-db", path: "/x", body: { a: 1 }, challenge: "answer-1" });
    await call({ service: "simple-db", path: "/upload", form: new FormData(), challenge: "answer-2" });
    const sent = (fetchImpl.mock.calls as [string, RequestInit][]).map(
      ([, init]) => (init.headers as Record<string, string>)["x-pilely-challenge"],
    );
    expect(sent).toEqual(["answer-1", "answer-2"]);
  });

  it("asks a function challenge once per request, after ready, and sends what it answers", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    let n = 0;
    const challenge = vi.fn(async () => `answer-${++n}`);
    await call({ service: "simple-db", path: "/x", challenge });
    await call({ service: "simple-db", path: "/x", challenge });
    expect(challenge).toHaveBeenCalledTimes(2);
    const sent = (fetchImpl.mock.calls as [string, RequestInit][]).map(
      ([, init]) => (init.headers as Record<string, string>)["x-pilely-challenge"],
    );
    expect(sent).toEqual(["answer-1", "answer-2"]);
  });

  it("refuses a challenge_required or challenge_failed 403 as a PilelyError with its code", async () => {
    stubWindow(
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(403, { ok: false, code: "challenge_required", reason: "this call needs a solved challenge" }),
        )
        .mockResolvedValueOnce(
          jsonResponse(403, { ok: false, code: "challenge_failed", reason: "the challenge answer was refused" }),
        ),
    );
    await expect(call({ service: "simple-db", path: "/x" })).rejects.toMatchObject({
      status: 403,
      code: "challenge_required",
    });
    await expect(call({ service: "simple-db", path: "/x", challenge: "used" })).rejects.toMatchObject({
      status: 403,
      code: "challenge_failed",
    });
  });

  it("calls simple-limiter on its own origin", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await call({ service: "simple-limiter", path: "/challenge" });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://simple-limiter.pilely.app/challenge");
  });

  it("calls simple-db-v3 on its own origin", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await call({ service: "simple-db-v3", path: "/apps/list" });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://simple-db-v3.pilely.app/apps/list");
  });

  it("never touches global fetch", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    stubWindow(fetchImpl);
    await call({ service: "simple-db", path: "/x" });
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});

describe("collectPages", () => {
  it("stops on a single, not-full page", async () => {
    const fetchPage = vi.fn().mockResolvedValue({ rows: [1, 2], nextCursor: null });
    const rows = await collectPages(fetchPage);
    expect(rows).toEqual([1, 2]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("walks a three-page listing to the end", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ rows: [1, 2], nextCursor: "a" })
      .mockResolvedValueOnce({ rows: [3, 4], nextCursor: "b" })
      .mockResolvedValueOnce({ rows: [5], nextCursor: null });
    const rows = await collectPages(fetchPage);
    expect(rows).toEqual([1, 2, 3, 4, 5]);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(fetchPage).toHaveBeenNthCalledWith(2, "a");
    expect(fetchPage).toHaveBeenNthCalledWith(3, "b");
  });

  it("keeps walking through short and empty pages while the cursor is non-null", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ rows: [], nextCursor: "a" })
      .mockResolvedValueOnce({ rows: [1], nextCursor: "b" })
      .mockResolvedValueOnce({ rows: [], nextCursor: "c" })
      .mockResolvedValueOnce({ rows: [], nextCursor: null });
    const rows = await collectPages(fetchPage);
    expect(rows).toEqual([1]);
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(fetchPage).toHaveBeenNthCalledWith(4, "c");
  });
});
