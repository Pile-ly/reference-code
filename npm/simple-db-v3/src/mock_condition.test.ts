import { describe, expect, it } from "vitest";

import { conditionHolds, parseCondition } from "./mock_condition.js";
import type { ConditionScope } from "./mock_condition.js";
import type { DbColumnType } from "./types.js";

const COLUMNS: Record<string, DbColumnType> = {
  title: "text",
  status: "text",
  price: "real",
  position: "integer",
  done: "boolean",
  meta: "json",
  photo: "file",
};

function scope(options: Partial<ConditionScope> = {}): ConditionScope {
  return { columnType: (name) => COLUMNS[name] ?? null, callerId: false, submitter: true, ...options };
}

function holds(text: string, row: Record<string, unknown>, options: Partial<ConditionScope> = {}, caller: string | null = null): boolean {
  const parsed = parseCondition(text, scope(options));
  if ("reason" in parsed) throw new Error(parsed.reason);
  return conditionHolds(parsed.condition, (name) => row[name] ?? null, caller);
}

function reasonOf(text: string, options: Partial<ConditionScope> = {}): string | null {
  const parsed = parseCondition(text, scope(options));
  return "reason" in parsed ? parsed.reason : null;
}

describe("what a condition accepts", () => {
  it("the empty text is every row", () => {
    expect(holds("", {})).toBe(true);
    expect(holds("   ", { title: "x" })).toBe(true);
  });

  it("comparisons, AND / OR / NOT and brackets", () => {
    const row = { status: "open", price: 12.5, position: 3, done: false };
    expect(holds("status = 'open' AND price >= 10", row)).toBe(true);
    expect(holds("status = 'closed' OR position < 5", row)).toBe(true);
    expect(holds("NOT (status = 'open')", row)).toBe(false);
    expect(holds("status != 'open' OR (position > 2 AND position <= 3)", row)).toBe(true);
    expect(holds("done = FALSE", row)).toBe(true);
    expect(holds("done != false", row)).toBe(false);
    expect(holds("position = -3", { position: -3 })).toBe(true);
  });

  it("AND binds tighter than OR", () => {
    expect(holds("status = 'a' OR status = 'b' AND position = 9", { status: "a", position: 1 })).toBe(true);
  });

  it("IN, BETWEEN and LIKE, each also with NOT", () => {
    const row = { title: "My Cat", status: "b", position: 5 };
    expect(holds("status IN ('a', 'b')", row)).toBe(true);
    expect(holds("status NOT IN ('a', 'b')", row)).toBe(false);
    expect(holds("position BETWEEN 5 AND 9", row)).toBe(true);
    expect(holds("position NOT BETWEEN 1 AND 4", row)).toBe(true);
    expect(holds("title LIKE '%cat'", row)).toBe(true);
    expect(holds("title LIKE 'my _at'", row)).toBe(true);
    expect(holds("title NOT LIKE '%dog%'", row)).toBe(true);
    expect(holds("title LIKE 'my.cat'", { title: "myxcat" })).toBe(false);
  });

  it("IS NULL and IS NOT NULL on a column of any type", () => {
    expect(holds("photo IS NULL", { photo: null })).toBe(true);
    expect(holds("meta IS NOT NULL", { meta: { a: 1 } })).toBe(true);
    expect(holds("title IS NOT NULL", {})).toBe(false);
  });

  it("the four functions", () => {
    const row = { title: "Cat", price: -2.5 };
    expect(holds("lower(title) = 'cat'", row)).toBe(true);
    expect(holds("UPPER(title) = 'CAT'", row)).toBe(true);
    expect(holds("length(title) = 3", row)).toBe(true);
    expect(holds("abs(price) = 2.5", row)).toBe(true);
  });

  it("a quote inside text is doubled; keywords read in any case", () => {
    expect(holds("title = 'it''s'", { title: "it's" })).toBe(true);
    expect(holds("title = 'a' or title = 'b'", { title: "b" })).toBe(true);
  });

  it("text compares in byte order, case-sensitive", () => {
    expect(holds("title < 'a'", { title: "Z" })).toBe(true);
    expect(holds("title = 'cat'", { title: "Cat" })).toBe(false);
  });

  it("the service fields a condition may name", () => {
    const row = { _created_at_ms: 10, _updated_at_ms: 20, _submitter_user_id: "u1" };
    expect(holds("_created_at_ms < _updated_at_ms", row)).toBe(true);
    expect(holds("_submitter_user_id = 'u1'", row)).toBe(true);
  });
});

describe("null and :caller_id", () => {
  it("a comparison with a null value never holds, and neither does its negation", () => {
    expect(holds("price > 1", { price: null })).toBe(false);
    expect(holds("NOT (price > 1)", { price: null })).toBe(false);
    expect(holds("price > 1 OR title = 'x'", { price: null, title: "x" })).toBe(true);
    expect(holds("status NOT IN ('a')", { status: null })).toBe(false);
  });

  it(":caller_id is the caller's id in a policy's rows", () => {
    const row = { _submitter_user_id: "u1" };
    expect(holds("_submitter_user_id = :caller_id", row, { callerId: true }, "u1")).toBe(true);
    expect(holds("_submitter_user_id = :caller_id", row, { callerId: true }, "u2")).toBe(false);
  });

  it("a signed-out visitor has no id: a comparison naming it never holds, negated or not", () => {
    const row = { _submitter_user_id: "u1" };
    expect(holds("_submitter_user_id = :caller_id", row, { callerId: true }, null)).toBe(false);
    expect(holds("_submitter_user_id != :caller_id", row, { callerId: true }, null)).toBe(false);
    expect(holds("NOT (_submitter_user_id = :caller_id)", row, { callerId: true }, null)).toBe(false);
  });
});

describe("what a condition refuses", () => {
  it.each([
    ["status = 'a'; DROP TABLE x", /`;`/],
    ["status = 'a' -- comment", /comment/],
    ["status <> 'a'", /`<>`/],
    ["status == 'a'", /`==`/],
    ['"status" = \'a\'', /`"`/],
    ["position + 1 = 2", /`\+`/],
    ["status = 'a", /never closed/],
    ["position = 1abc", /malformed/],
    ["nope = 1", /not a column/],
    ["price = NULL", /IS NULL/],
    ["substr(title) = 'a'", /not a function/],
    ["status = (SELECT 1)", /expected a column or a value/],
    ["status = 'a' AND", /end of the condition/],
    ["status IN ()", /expected a column or a value/],
    ["status IN (title)", /values only/],
    ["status IN (upper('x'))", /values only/],
    ["id = 'x'", /cannot be named/],
    ["_version = 1", /cannot be named/],
  ])("%s", (text, reason) => {
    expect(reasonOf(text)).toMatch(reason);
  });

  it("a value must be of the column's type", () => {
    expect(reasonOf("title = 5")).toMatch(/same type/);
    expect(reasonOf("position = 'x'")).toMatch(/same type/);
    expect(reasonOf("done = 1")).toMatch(/same type/);
    expect(reasonOf("position = 1.5")).toMatch(/same type/);
    expect(reasonOf("price = 1")).toBeNull();
    expect(reasonOf("price >= 1.5")).toBeNull();
  });

  it("a boolean takes =, != and IN only; json and file only IS NULL", () => {
    expect(reasonOf("done > FALSE")).toMatch(/boolean/);
    expect(reasonOf("done BETWEEN FALSE AND TRUE")).toMatch(/boolean/);
    expect(reasonOf("done IN (TRUE, FALSE)")).toBeNull();
    expect(reasonOf("meta = 'x'")).toMatch(/json column/);
    expect(reasonOf("photo = 'x'")).toMatch(/file column/);
    expect(reasonOf("title LIKE 5")).toMatch(/LIKE takes text/);
  });

  it(":caller_id outside a policy's rows, and _submitter_user_id from a signed-out visitor", () => {
    expect(reasonOf("_submitter_user_id = :caller_id")).toMatch(/only in a policy's rows/);
    expect(reasonOf("_submitter_user_id = 'u1'", { submitter: false })).toMatch(/signed-out visitor/);
    expect(reasonOf("title = :other")).toMatch(/:caller_id/);
  });

  it("the limits: 4,000 characters, 100 comparisons, IN of 1 to 100 values, nesting 64 deep", () => {
    expect(reasonOf(`title = '${"x".repeat(4000)}'`)).toMatch(/4000 characters/);
    expect(reasonOf(Array.from({ length: 101 }, () => "position = 1").join(" OR "))).toMatch(/100 comparisons/);
    expect(reasonOf(Array.from({ length: 100 }, () => "position = 1").join(" OR "))).toBeNull();
    expect(reasonOf(`position IN (${Array.from({ length: 101 }, (_, i) => i).join(",")})`)).toMatch(/1 to 100 values/);
    expect(reasonOf(`${"(".repeat(65)}position = 1${")".repeat(65)}`)).toMatch(/64 deep/);
    expect(reasonOf(`${"(".repeat(64)}position = 1${")".repeat(64)}`)).toBeNull();
  });

  it("a column of unknown type compares with every value and reads null", () => {
    const loose: Partial<ConditionScope> = { columnType: () => "any" };
    expect(reasonOf("anything = 'x' AND anything > 3", loose)).toBeNull();
    expect(holds("unseen = 'x'", {}, loose)).toBe(false);
    expect(holds("unseen IS NULL", {}, loose)).toBe(true);
  });
});
