// The fake's reading of a condition: the service's own small grammar,
// parsed, type-checked against a table's columns and held on one row in
// memory. Used only by mock.ts, so a production build carries none of it.
//
//   condition := or
//   or        := and ( OR and )*
//   and       := not ( AND not )*
//   not       := NOT not | test
//   test      := '(' condition ')'
//              | name IS [NOT] NULL
//              | operand compare operand
//              | operand [NOT] IN '(' value ( ',' value )* ')'
//              | operand [NOT] BETWEEN operand AND operand
//              | operand [NOT] LIKE operand
//   operand   := name | value | func '(' operand ')'
//   value     := 'text' | number | TRUE | FALSE | :caller_id
//
// A row satisfies a condition only when it is true: a comparison with a
// value that reads `null` is neither true nor false, and neither is its
// negation — which is how `:caller_id` never holds for a signed-out
// visitor.

import type { DbColumnType } from "./types.js";

export const MAX_CONDITION_CHARS = 4000;
export const MAX_COMPARISONS = 100;
export const MAX_IN_VALUES = 100;
export const MAX_DEPTH = 64;

/** What a condition may name. */
export interface ConditionScope {
  /** The type of a column of the table; `"any"` for a column whose type is
   *  not known (it compares with every value); `null` for no such column. */
  columnType(name: string): DbColumnType | "any" | null;
  /** Whether `:caller_id` may appear (a policy's `rows` only). */
  callerId: boolean;
  /** Whether `_submitter_user_id` may be named (never by a signed-out
   *  visitor). */
  submitter: boolean;
}

type CompareOp = "=" | "!=" | "<" | "<=" | ">" | ">=";
type FuncName = "lower" | "upper" | "length" | "abs";

type Operand =
  | { kind: "column"; name: string }
  | { kind: "value"; value: string | number | boolean }
  | { kind: "caller" }
  | { kind: "call"; func: FuncName; arg: Operand };

/** A condition that passed the grammar and the table's columns. */
export type ConditionExpr =
  | { kind: "and" | "or"; left: ConditionExpr; right: ConditionExpr }
  | { kind: "not"; inner: ConditionExpr }
  | { kind: "compare"; left: Operand; op: CompareOp; right: Operand }
  | { kind: "in"; operand: Operand; values: Operand[]; negated: boolean }
  | { kind: "between"; operand: Operand; low: Operand; high: Operand; negated: boolean }
  | { kind: "like"; operand: Operand; pattern: Operand; negated: boolean }
  | { kind: "is_null"; column: string; negated: boolean };

type Keyword = "AND" | "OR" | "NOT" | "IN" | "BETWEEN" | "LIKE" | "IS" | "NULL" | "TRUE" | "FALSE";
const KEYWORDS: readonly Keyword[] = ["AND", "OR", "NOT", "IN", "BETWEEN", "LIKE", "IS", "NULL", "TRUE", "FALSE"];
const FUNCS: readonly FuncName[] = ["lower", "upper", "length", "abs"];

type Token =
  | { t: "name"; name: string }
  | { t: "keyword"; keyword: Keyword }
  | { t: "text"; text: string }
  | { t: "number"; value: number; whole: boolean }
  | { t: "caller" }
  | { t: "compare"; op: CompareOp }
  | { t: "minus" }
  | { t: "(" }
  | { t: ")" }
  | { t: "," };

class ConditionError extends Error {}

function fail(reason: string): never {
  throw new ConditionError(reason);
}

const WORD = /[A-Za-z0-9_]/;

function lex(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const c = text[at] as string;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      at += 1;
    } else if (c === "(" || c === ")" || c === ",") {
      tokens.push({ t: c });
      at += 1;
    } else if (c === "'") {
      let out = "";
      let i = at + 1;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        out += text[i];
        i += 1;
      }
      if (!closed) fail(`the text opening at ${at} is never closed`);
      tokens.push({ t: "text", text: out });
      at = i;
    } else if (c >= "0" && c <= "9") {
      const match = /^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(at));
      const raw = match ? match[0] : "";
      const after = text[at + raw.length];
      if (raw === "" || (after !== undefined && (WORD.test(after) || after === "."))) {
        fail(`the number at ${at} is malformed`);
      }
      tokens.push({ t: "number", value: Number(raw), whole: /^[0-9]+$/.test(raw) });
      at += raw.length;
    } else if (c === ":") {
      const word = /^:[A-Za-z0-9_]*/.exec(text.slice(at))?.[0] ?? ":";
      if (word !== ":caller_id") fail(`\`${word}\` at ${at} is not a value: the only one of its kind is \`:caller_id\``);
      tokens.push({ t: "caller" });
      at += word.length;
    } else if (c === "-") {
      if (text[at + 1] === "-") fail(`a comment at ${at} is not allowed`);
      tokens.push({ t: "minus" });
      at += 1;
    } else if (c === "=" || c === "!" || c === "<" || c === ">") {
      const two = text.slice(at, at + 2);
      if (two === "<>" || two === "==") fail(`\`${two}\` at ${at} is not allowed: write \`!=\` or \`=\``);
      if (two === "!=" || two === "<=" || two === ">=") {
        tokens.push({ t: "compare", op: two });
        at += 2;
      } else if (c === "!") {
        fail(`\`!\` at ${at} is not allowed`);
      } else {
        tokens.push({ t: "compare", op: c });
        at += 1;
      }
    } else if (/[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z0-9_]+/.exec(text.slice(at))?.[0] ?? c;
      const keyword = KEYWORDS.find((k) => k === word.toUpperCase());
      tokens.push(keyword ? { t: "keyword", keyword } : { t: "name", name: word });
      at += word.length;
    } else {
      fail(`\`${c}\` at ${at} is not allowed in a condition`);
    }
  }
  return tokens;
}

/** The type of an operand. `any` compares with everything. */
type Kind = "text" | "integer" | "real" | "boolean" | "any";

interface Typed {
  kind: Kind;
  /** A plain value, as opposed to a column or a function. */
  literal: boolean;
  /** How the operand reads in a reason. */
  label: string;
  operand: Operand;
}

function isNumber(kind: Kind): boolean {
  return kind === "integer" || kind === "real";
}

function describe(token: Token | undefined): string {
  if (!token) return "the end of the condition";
  switch (token.t) {
    case "name":
      return `\`${token.name}\``;
    case "keyword":
      return token.keyword;
    case "text":
      return "a text value";
    case "number":
      return "a number";
    case "caller":
      return "`:caller_id`";
    case "compare":
      return `\`${token.op}\``;
    case "minus":
      return "`-`";
    default:
      return `\`${token.t}\``;
  }
}

class Parser {
  private at = 0;
  private depth = 0;
  private comparisons = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly scope: ConditionScope,
  ) {}

  parse(): ConditionExpr {
    const expr = this.or();
    if (this.at < this.tokens.length) fail(`unexpected ${describe(this.peek())}`);
    return expr;
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.at + offset];
  }

  private next(): Token | undefined {
    const token = this.tokens[this.at];
    this.at += 1;
    return token;
  }

  private eatKeyword(keyword: Keyword): boolean {
    const token = this.peek();
    if (token?.t === "keyword" && token.keyword === keyword) {
      this.at += 1;
      return true;
    }
    return false;
  }

  private expect(t: "(" | ")", what: string): void {
    const token = this.next();
    if (token?.t !== t) fail(`expected ${what}, found ${describe(token)}`);
  }

  private deeper(): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) fail(`brackets and NOT nest at most ${MAX_DEPTH} deep`);
  }

  private counted(): void {
    this.comparisons += 1;
    if (this.comparisons > MAX_COMPARISONS) fail(`a condition holds at most ${MAX_COMPARISONS} comparisons`);
  }

  private or(): ConditionExpr {
    let left = this.and();
    while (this.eatKeyword("OR")) {
      left = { kind: "or", left, right: this.and() };
    }
    return left;
  }

  private and(): ConditionExpr {
    let left = this.not();
    while (this.eatKeyword("AND")) {
      left = { kind: "and", left, right: this.not() };
    }
    return left;
  }

  private not(): ConditionExpr {
    if (this.eatKeyword("NOT")) {
      this.deeper();
      const inner = this.not();
      this.depth -= 1;
      return { kind: "not", inner };
    }
    return this.test();
  }

  private test(): ConditionExpr {
    if (this.peek()?.t === "(") {
      this.at += 1;
      this.deeper();
      const inner = this.or();
      this.depth -= 1;
      this.expect(")", "`)`");
      return inner;
    }
    this.counted();
    // `name IS [NOT] NULL` takes a column of any type, `json` and `file`
    // included, so it is read before the name is typed.
    const first = this.peek();
    const second = this.peek(1);
    if (first?.t === "name" && second?.t === "keyword" && second.keyword === "IS") {
      this.at += 2;
      const negated = this.eatKeyword("NOT");
      if (!this.eatKeyword("NULL")) fail(`expected NULL after IS${negated ? " NOT" : ""}`);
      return { kind: "is_null", column: this.columnName(first.name), negated };
    }
    const left = this.operand();
    const token = this.next();
    if (token?.t === "compare") {
      const right = this.operand();
      this.checkPair(left, right, token.op);
      return { kind: "compare", left: left.operand, op: token.op, right: right.operand };
    }
    if (token?.t === "keyword") {
      if (token.keyword === "IS") fail(`IS NULL and IS NOT NULL take a column, found ${left.label}`);
      let keyword: Keyword = token.keyword;
      let negated = false;
      if (keyword === "NOT") {
        const after = this.next();
        if (after?.t !== "keyword" || !["IN", "BETWEEN", "LIKE"].includes(after.keyword)) {
          fail("expected IN, BETWEEN or LIKE after NOT");
        }
        keyword = after.keyword;
        negated = true;
      }
      if (keyword === "IN") return this.inList(left, negated);
      if (keyword === "BETWEEN") return this.between(left, negated);
      if (keyword === "LIKE") return this.like(left, negated);
    }
    return fail(`expected a comparison after ${left.label}, found ${describe(token)}`);
  }

  private inList(left: Typed, negated: boolean): ConditionExpr {
    this.expect("(", "`(` after IN");
    const values: Operand[] = [];
    for (;;) {
      const value = this.operand();
      if (!value.literal) fail(`IN (...) takes values only, found ${value.label}`);
      this.checkPair(left, value, "=");
      values.push(value.operand);
      if (values.length > MAX_IN_VALUES) fail(`IN (...) takes 1 to ${MAX_IN_VALUES} values`);
      const token = this.next();
      if (token?.t === ")") break;
      if (token?.t !== ",") fail("expected `,` or `)` in IN (...)");
    }
    return { kind: "in", operand: left.operand, values, negated };
  }

  private between(left: Typed, negated: boolean): ConditionExpr {
    const low = this.operand();
    if (!this.eatKeyword("AND")) fail("expected AND between the two bounds of BETWEEN");
    const high = this.operand();
    this.checkPair(left, low, null);
    this.checkPair(left, high, null);
    return { kind: "between", operand: left.operand, low: low.operand, high: high.operand, negated };
  }

  private like(left: Typed, negated: boolean): ConditionExpr {
    const pattern = this.operand();
    for (const side of [left, pattern]) {
      if (side.kind !== "text" && side.kind !== "any") fail(`LIKE takes text on both sides, found ${side.label}`);
    }
    return { kind: "like", operand: left.operand, pattern: pattern.operand, negated };
  }

  /** Whether `left` and `right` may be compared. `op` is the comparison
   *  (`null` for BETWEEN, which orders). */
  private checkPair(left: Typed, right: Typed, op: CompareOp | null): void {
    const mismatch = (): never => fail(`${left.label} and ${right.label} are not of the same type`);
    if (left.kind !== "any" && right.kind !== "any") {
      if (isNumber(left.kind) && isNumber(right.kind)) {
        // An integer column takes no fractional literal.
        const fractional = (a: Typed, b: Typed) => a.kind === "integer" && !a.literal && b.kind === "real" && b.literal;
        if (fractional(left, right) || fractional(right, left)) mismatch();
      } else if (left.kind !== right.kind) {
        mismatch();
      }
    }
    if ((left.kind === "boolean" || right.kind === "boolean") && op !== "=" && op !== "!=") {
      fail("a boolean takes `=`, `!=` and IN only");
    }
  }

  private operand(): Typed {
    const token = this.next();
    switch (token?.t) {
      case "minus": {
        const number = this.next();
        if (number?.t !== "number") return fail("`-` must be followed by a number");
        return this.value(-number.value, number.whole ? "integer" : "real", `-${number.value}`);
      }
      case "number":
        return this.value(token.value, token.whole ? "integer" : "real", String(token.value));
      case "text":
        return this.value(token.text, "text", `'${token.text}'`);
      case "caller":
        if (!this.scope.callerId) fail("`:caller_id` is allowed only in a policy's rows");
        return { kind: "text", literal: true, label: "`:caller_id`", operand: { kind: "caller" } };
      case "keyword":
        if (token.keyword === "TRUE" || token.keyword === "FALSE") {
          return this.value(token.keyword === "TRUE", "boolean", token.keyword);
        }
        if (token.keyword === "NULL") {
          return fail("NULL is not a value to compare with: write IS NULL or IS NOT NULL");
        }
        return fail(`expected a column or a value, found ${describe(token)}`);
      case "name":
        if (this.peek()?.t === "(") return this.call(token.name);
        return {
          kind: this.columnKind(token.name),
          literal: false,
          label: `\`${token.name}\``,
          operand: { kind: "column", name: token.name },
        };
      default:
        return fail(`expected a column or a value, found ${describe(token)}`);
    }
  }

  private value(value: string | number | boolean, kind: Kind, label: string): Typed {
    return { kind, literal: true, label, operand: { kind: "value", value } };
  }

  /** `func ( operand )`, the name already read. */
  private call(name: string): Typed {
    const func = FUNCS.find((f) => f === name.toLowerCase());
    if (!func) return fail(`\`${name}\` is not a function a condition may call: lower, upper, length, abs`);
    this.at += 1;
    this.deeper();
    const arg = this.operand();
    this.depth -= 1;
    this.expect(")", `\`)\` after ${func}(`);
    const wantsText = func !== "abs";
    if (arg.kind !== "any" && (wantsText ? arg.kind !== "text" : !isNumber(arg.kind))) {
      fail(`${func}() takes ${wantsText ? "text" : "a number"}, found ${arg.label}`);
    }
    const kind: Kind = func === "length" ? "integer" : arg.kind;
    // A function of a value is no plain value: IN (...) refuses it.
    return { kind, literal: false, label: `${func}(${arg.label})`, operand: { kind: "call", func, arg: arg.operand } };
  }

  /** A name a condition may put under `IS [NOT] NULL`. */
  private columnName(name: string): string {
    if (this.reservedKind(name) === null && this.scope.columnType(name) === null) {
      fail(`\`${name}\` is not a column of the table`);
    }
    return name;
  }

  /** The type of a name used as a value. */
  private columnKind(name: string): Kind {
    const reserved = this.reservedKind(name);
    if (reserved !== null) return reserved;
    const type = this.scope.columnType(name);
    if (type === null) return fail(`\`${name}\` is not a column of the table`);
    if (type === "json" || type === "file") {
      return fail(`\`${name}\` is a ${type} column: it takes only IS NULL and IS NOT NULL`);
    }
    return type;
  }

  /** The type of a service field a condition may name; `null` for a name
   *  that is no service field. */
  private reservedKind(name: string): Kind | null {
    if (name === "_created_at_ms" || name === "_updated_at_ms") return "integer";
    if (name === "_submitter_user_id") {
      if (!this.scope.submitter) fail("`_submitter_user_id` cannot be named by a signed-out visitor");
      return "text";
    }
    if (name === "id" || name.startsWith("_")) fail(`\`${name}\` cannot be named in a condition`);
    return null;
  }
}

/** Reads `text` as a condition over `scope`. `null` is the condition every
 *  row satisfies (the empty text); `{ reason }` is the `400`'s reason. */
export function parseCondition(text: string, scope: ConditionScope): { condition: ConditionExpr | null } | { reason: string } {
  if (text.length > MAX_CONDITION_CHARS) {
    return { reason: `a condition holds at most ${MAX_CONDITION_CHARS} characters` };
  }
  try {
    const tokens = lex(text);
    if (tokens.length === 0) return { condition: null };
    return { condition: new Parser(tokens, scope).parse() };
  } catch (error) {
    if (error instanceof ConditionError) return { reason: `condition: ${error.message}` };
    throw error;
  }
}

type Scalar = string | number | boolean | null;
/** SQL's three values: `null` is "unknown". */
type Truth = boolean | null;

const encoder = new TextEncoder();

/** Byte order, as SQLite compares text. */
function compareText(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i += 1) {
    const diff = (x[i] as number) - (y[i] as number);
    if (diff !== 0) return diff;
  }
  return x.length - y.length;
}

/** The order of two values of one type; `null` when they are of two. */
function order(a: Scalar, b: Scalar): number | null {
  if (typeof a === "string" && typeof b === "string") return compareText(a, b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return null;
}

function compare(a: Scalar, op: CompareOp, b: Scalar): Truth {
  if (a === null || b === null) return null;
  const diff = order(a, b);
  if (diff === null) return null;
  switch (op) {
    case "=":
      return diff === 0;
    case "!=":
      return diff !== 0;
    case "<":
      return diff < 0;
    case "<=":
      return diff <= 0;
    case ">":
      return diff > 0;
    default:
      return diff >= 0;
  }
}

function not(truth: Truth): Truth {
  return truth === null ? null : !truth;
}

function and(a: Truth, b: Truth): Truth {
  if (a === false || b === false) return false;
  return a === null || b === null ? null : true;
}

function or(a: Truth, b: Truth): Truth {
  if (a === true || b === true) return true;
  return a === null || b === null ? null : false;
}

/** ASCII letters only, as SQLite's `lower`, `upper` and `LIKE` fold. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function asciiUpper(text: string): string {
  return text.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function like(text: string, pattern: string): boolean {
  let source = "";
  for (const c of asciiLower(pattern)) {
    source += c === "%" ? "[\\s\\S]*" : c === "_" ? "[\\s\\S]" : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "u").test(asciiLower(text));
}

/** Whether `condition` is true on the row `read` reads the fields of, with
 *  `:caller_id` bound to `callerId` (`null`: a signed-out visitor). */
export function conditionHolds(
  condition: ConditionExpr | null,
  read: (name: string) => unknown,
  callerId: string | null,
): boolean {
  function scalar(operand: Operand): Scalar {
    switch (operand.kind) {
      case "value":
        return operand.value;
      case "caller":
        return callerId;
      case "column": {
        const value = read(operand.name);
        return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
      }
      default: {
        const arg = scalar(operand.arg);
        if (arg === null) return null;
        if (operand.func === "abs") return typeof arg === "number" ? Math.abs(arg) : null;
        if (typeof arg !== "string") return null;
        if (operand.func === "length") return Array.from(arg).length;
        return operand.func === "lower" ? asciiLower(arg) : asciiUpper(arg);
      }
    }
  }

  function truth(expr: ConditionExpr): Truth {
    switch (expr.kind) {
      case "and":
        return and(truth(expr.left), truth(expr.right));
      case "or":
        return or(truth(expr.left), truth(expr.right));
      case "not":
        return not(truth(expr.inner));
      case "compare":
        return compare(scalar(expr.left), expr.op, scalar(expr.right));
      case "in": {
        const value = scalar(expr.operand);
        const found = expr.values.reduce<Truth>((seen, each) => or(seen, compare(value, "=", scalar(each))), false);
        return expr.negated ? not(found) : found;
      }
      case "between": {
        const value = scalar(expr.operand);
        const inside = and(compare(value, ">=", scalar(expr.low)), compare(value, "<=", scalar(expr.high)));
        return expr.negated ? not(inside) : inside;
      }
      case "like": {
        const text = scalar(expr.operand);
        const pattern = scalar(expr.pattern);
        if (typeof text !== "string" || typeof pattern !== "string") return null;
        return expr.negated ? !like(text, pattern) : like(text, pattern);
      }
      default: {
        const value = read(expr.column);
        const isNull = value === null || value === undefined;
        return expr.negated ? !isNull : isNull;
      }
    }
  }

  return condition === null || truth(condition) === true;
}

/** The order of two rows' sort values, ascending: `null` first, then
 *  `false` before `true`, numbers numerically, text in byte order. */
export function compareSortValues(a: unknown, b: unknown): number {
  const x = typeof a === "string" || typeof a === "number" || typeof a === "boolean" ? a : null;
  const y = typeof b === "string" || typeof b === "number" || typeof b === "boolean" ? b : null;
  if (x === null || y === null) return x === y ? 0 : x === null ? -1 : 1;
  return order(x, y) ?? 0;
}
