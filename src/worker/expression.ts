// SPDX-License-Identifier: Apache-2.0
// Checks the CEL of a workflow (https://cel.dev) without ever running it: that it can be
// parsed, that it is small, and that it reads only what every Fort has. Flow checks the
// types when it imports the workflow, and limits the cost of every run.

export const EXPRESSION_MAX = 1000;
const DEPTH_MAX = 16;
const NODES_MAX = 200;
/** Macros inside macros: each one multiplies the work of the one around it. */
const MACRO_DEPTH_MAX = 2;

const MACROS = new Set(["all", "exists", "exists_one", "map", "filter"]);
const FUNCTIONS = new Set([
  "size", "int", "uint", "double", "string", "bool", "bytes", "duration", "timestamp", "type", "dyn", "has",
]);
const METHODS = new Set([
  "size", "contains", "startsWith", "endsWith", "matches", "getFullYear", "getMonth", "getDate", "getDayOfMonth",
  "getDayOfWeek", "getDayOfYear", "getHours", "getMinutes", "getSeconds", "getMilliseconds",
]);
/** These only have a meaning in one Fort. Refused as any word, also in quotes, as Flow does. */
const LOCAL = /\b(?:actor|instance|milestone_id|milestone_key)\b/;

const TOKEN =
  /\s*(?:(?<number>(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)[uU]?)|(?<string>[rRbB]{0,2}(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'))|(?<name>[A-Za-z_][A-Za-z0-9_]*)|(?<sign>\|\||&&|[=!<>]=|[-+*/%<>!?:.,()[\]{}]))/y;

interface Token {
  kind: "number" | "string" | "name" | "sign" | "end";
  text: string;
}

class Refusal extends Error {}

function tokens(source: string): Token[] {
  const found: Token[] = [];
  const end = source.trimEnd().length;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const groups = TOKEN.exec(source)?.groups;
    if (!groups) throw new Refusal("is not a valid expression");
    for (const kind of ["number", "string", "name", "sign"] as const) {
      const text = groups[kind];
      if (text !== undefined) found.push({ kind, text });
    }
  }
  return found;
}

const BINARY = [["||"], ["&&"], ["==", "!=", "<", "<=", ">", ">=", "in"], ["+", "-"], ["*", "/", "%"]];

class Parser {
  private at = 0;
  private nodes = 0;
  private macros = 0;
  private readonly names: Set<string>;
  private readonly methods: ReadonlySet<string>;

  constructor(private readonly list: Token[], scope: ExpressionScope) {
    this.names = new Set(scope.names);
    this.methods = new Set([...METHODS, ...(scope.methods ?? [])]);
  }

  parse(): void {
    this.expression(0);
    if (this.next.kind !== "end") throw new Refusal("is not a valid expression");
  }

  private get next(): Token {
    return this.list[this.at] ?? { kind: "end", text: "" };
  }

  private take(...signs: string[]): boolean {
    const { kind, text } = this.next;
    if ((kind !== "sign" && text !== "in") || !signs.includes(text)) return false;
    this.at++;
    return true;
  }

  private expect(sign: string): void {
    if (!this.take(sign)) throw new Refusal("is not a valid expression");
  }

  private name(): string {
    const { kind, text } = this.next;
    if (kind !== "name") throw new Refusal("is not a valid expression");
    this.at++;
    return text;
  }

  private count(): void {
    if (++this.nodes > NODES_MAX) throw new Refusal("is too complex");
  }

  private expression(depth: number): void {
    if (depth > DEPTH_MAX) throw new Refusal("is nested too deeply");
    this.binary(0, depth);
    if (this.take("?")) {
      this.binary(0, depth + 1);
      this.expect(":");
      this.expression(depth + 1);
    }
  }

  private binary(level: number, depth: number): void {
    const signs = BINARY[level];
    if (!signs) {
      this.unary(depth);
      return;
    }
    do {
      this.count();
      this.binary(level + 1, depth);
    } while (this.take(...signs));
  }

  private unary(depth: number): void {
    while (this.take("!", "-")) this.count();
    this.primary(depth);
    for (;;) {
      if (this.take(".")) {
        const name = this.name();
        if (!this.take("(")) continue;
        this.count();
        if (MACROS.has(name)) this.macro(depth);
        else if (this.methods.has(name)) this.items(")", depth);
        else throw new Refusal(`has an unknown function ${name}`);
      } else if (this.take("[")) {
        // Only what is written out, so that no name can be put together from parts.
        const { kind, text } = this.next;
        if ((kind !== "string" && kind !== "number") || text.includes("\\")) {
          throw new Refusal("must use a plain text or number in [ ]");
        }
        this.at++;
        this.expect("]");
      } else return;
    }
  }

  private macro(depth: number): void {
    if (++this.macros > MACRO_DEPTH_MAX) throw new Refusal("is nested too deeply");
    const name = this.name();
    const isNew = !this.names.has(name);
    this.names.add(name);
    this.expect(",");
    this.items(")", depth);
    if (isNew) this.names.delete(name);
    this.macros--;
  }

  /** Expressions with commas between them, up to the sign that ends them. */
  private items(end: string, depth: number): void {
    if (this.take(end)) return;
    do this.expression(depth + 1);
    while (this.take(","));
    this.expect(end);
  }

  private primary(depth: number): void {
    this.count();
    const { kind, text } = this.next;
    if (kind === "number" || kind === "string") {
      this.at++;
    } else if (kind === "name") {
      this.at++;
      if (this.take("(")) {
        if (!FUNCTIONS.has(text)) throw new Refusal(`has an unknown function ${text}`);
        this.items(")", depth);
      } else if (!["true", "false", "null"].includes(text) && !this.names.has(text)) {
        throw new Refusal(`has an unknown name ${text}`);
      }
    } else if (this.take("(")) {
      this.expression(depth + 1);
      this.expect(")");
    } else if (this.take("[")) {
      this.items("]", depth);
    } else if (this.take("{")) {
      if (this.take("}")) return;
      do {
        this.expression(depth + 1);
        this.expect(":");
        this.expression(depth + 1);
      } while (this.take(","));
      this.expect("}");
    } else throw new Refusal("is not a valid expression");
  }
}

export interface ExpressionScope {
  /** What the expression can read. */
  names: Iterable<string>;
  /** Functions of texts besides those of CEL. */
  methods?: readonly string[];
}

/** What is wrong with an expression, if anything. */
export function expressionProblem(source: string, scope: ExpressionScope): string | undefined {
  if (source.length > EXPRESSION_MAX) return `must be at most ${String(EXPRESSION_MAX)} characters`;
  if (LOCAL.test(source)) return "must not read who acts, the board or its milestones, which belong to one Fort";
  try {
    new Parser(tokens(source), scope).parse();
    return undefined;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
}
