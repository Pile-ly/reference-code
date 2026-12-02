// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock mode is a build-time switch read when modules load, so it is set
// before any import below is evaluated.
vi.hoisted(() => {
  vi.stubEnv("VITE_PILELY_MOCK", "1");
});

import { PilelyError, PilelyProvider, resetMock, usePilelyAuth } from "@pilely/core";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { useCreateRecord, useCreateTable, useRecordCount, useRecords, useUpdateRecord } from "./index.js";
import type { DbFile, DbRecord } from "./index.js";

interface Comment extends DbRecord {
  body: string | null;
}

interface Task extends DbRecord {
  title: string | null;
  position: number | null;
}

interface Photo extends DbRecord {
  image: DbFile | null;
}

let globalFetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetMock();
  globalFetchSpy = vi.fn();
  vi.stubGlobal("fetch", globalFetchSpy);
});

afterEach(() => {
  cleanup();
  expect(globalFetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  resetMock();
});

afterAll(() => {
  vi.unstubAllEnvs();
});

function wrapper({ children }: { children: ReactNode }): ReactNode {
  return <PilelyProvider>{children}</PilelyProvider>;
}

describe("hooks against the mock runtime", () => {
  it("a signed-out comment is refused with the uniform 404; after an in-place sign-in the write lands", async () => {
    const challenge = vi.fn(async () => "mock-answer");
    const { result } = renderHook(
      () => ({
        auth: usePilelyAuth(),
        comments: useRecords<Comment>("comments"),
        add: useCreateRecord<Comment>("comments", { challenge }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.comments.isSuccess).toBe(true));
    expect(result.current.auth.user).toBeNull();
    expect(result.current.comments.data).toEqual([]);

    await act(async () => {
      await result.current.add.mutateAsync({ body: "hi" }).catch(() => undefined);
    });
    await waitFor(() => expect(result.current.add.isError).toBe(true));
    expect(result.current.add.error).toBeInstanceOf(PilelyError);
    expect(result.current.add.error).toMatchObject({ status: 404, code: "not_found" });

    await act(() => result.current.auth.signIn());
    await act(() => result.current.add.mutateAsync({ body: "hi" }));
    await waitFor(() => expect(result.current.comments.data?.map((c) => c.body)).toEqual(["hi"]));
    expect(result.current.comments.data?.[0]?._submitter_user_id).toBe("mock-user");
    // The fake ignores a challenge; the function was still asked per request.
    expect(challenge).toHaveBeenCalledTimes(2);

    act(() => result.current.auth.signOut());
    await waitFor(() => expect(result.current.comments.data?.[0]).not.toHaveProperty("_submitter_user_id"));
  });

  it("a File in useCreateRecord uploads to the fake and attaches; nothing reaches the network", async () => {
    const { result } = renderHook(
      () => ({
        auth: usePilelyAuth(),
        photos: useRecords<Photo>("photos", { fileUrls: true }),
        add: useCreateRecord<Photo>("photos"),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.photos.isSuccess).toBe(true));
    await act(() => result.current.auth.signIn());
    const file = new File(["png!"], "cat.png", { type: "image/png" });
    const created = await act(() => result.current.add.mutateAsync({ image: file }));
    expect(created.image).toMatchObject({ content_type: "image/png", size_bytes: 4 });
    await waitFor(() => expect(result.current.photos.data?.[0]?.image?.url).toEqual(expect.any(String)));
  });

  it("a table, a where, a sort and a count answer over the fake, and a write refreshes them", async () => {
    const { result } = renderHook(
      () => ({
        auth: usePilelyAuth(),
        createTable: useCreateTable(),
        board: useRecords<Task>("tasks", { where: "position >= 2", sort: { by: "position", dir: "asc" } }),
        open: useRecordCount("tasks", { where: "position >= 2" }),
        add: useCreateRecord<Task>("tasks"),
        update: useUpdateRecord<Task>("tasks"),
      }),
      { wrapper },
    );
    await act(() => result.current.auth.signIn());
    await act(() =>
      result.current.createTable.mutateAsync({
        table: "tasks",
        columns: [
          { name: "title", type: "text" },
          { name: "position", type: "integer" },
        ],
        indexes: ["position"],
      }),
    );
    const made: Task[] = [];
    for (const [title, position] of [
      ["c", 3],
      ["a", 1],
      ["d", 4],
    ] as const) {
      made.push(await act(() => result.current.add.mutateAsync({ title, position })));
    }
    await waitFor(() => expect(result.current.board.data?.map((t) => t.title)).toEqual(["c", "d"]));
    await waitFor(() => expect(result.current.open.data).toBe(2));

    const a = made.find((task) => task.title === "a") as Task;
    await act(() => result.current.update.mutateAsync({ id: a.id, patch: {}, inc: { position: 1 }, if: "position = 1" }));
    await waitFor(() => expect(result.current.board.data?.map((t) => t.title)).toEqual(["a", "c", "d"]));
    await waitFor(() => expect(result.current.open.data).toBe(3));
  });
});
