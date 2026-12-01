// A2UI Express compiler — the agent-side "brains".
//
// Parses the compact A2UI Express DSL the model writes inside <a2ui>...</a2ui>
// blocks and compiles it into validated A2UI wire messages. A2UI Express is a
// compact notation (positional constructor calls + `$`-prefixed data bindings)
// that the model emits ~3x cheaper than raw wire JSON; the server compiles and
// validates it against the catalog so the client only ever receives valid
// surfaces. See docs/A2UI.md "A2UI Express DSL Output Contract".
//
// Supported subset (enough for AutoAccounts surfaces):
//   <a2ui>
//   $/a/b = value            data-model binding (literal or a $ path)
//   root = Component(...)     component (vars hold ids; nesting is inline)
//   </a2ui>
// Expressions: string / number / bool / null / $/path / {..} / [..] /
// Component(args) / Event(name, ctx) / formatCurrency(args) / _ placeholder /
// keyword args (name=val) mixed with positional.

import type {
  Action,
  AgentToRendererMessage,
  ComponentNode,
  DynamicValue,
  JsonValue,
  Surface,
} from "./protocol";
import {
  AUTOACCOUNTS_CATALOG,
  type A2uiCatalog,
  getCatalogFunction,
  validateComponentNode,
} from "./catalog";
import { getByPath } from "./protocol";

// ── Tokenizer ─────────────────────────────────────────────────────────────────

type Tok =
  | { t: "str"; v: string }
  | { t: "num"; v: number }
  | { t: "path"; v: string }
  | { t: "ident"; v: string }
  | { t: "true" | "false" | "null" }
  | { t: "under" } // _ placeholder
  | { t: "p"; v: "(" | ")" | "{" | "}" | "[" | "]" | "," | "=" | ":" | ";" };

const KEYWORDS = new Set(["true", "false", "null"]);

/** Collapse newlines that fall inside balanced ()/[]/{} or strings to spaces,
 *  so a multi-line nested call is one statement; depth-0 newlines separate
 *  statements. */
function normalizeLogicalLines(src: string): string {
  let out = "";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    if (c === "\n") {
      out += depth === 0 ? ";\n" : " ";
      continue;
    }
    out += c;
  }
  return out;
}

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const s = src;
  const isIdentStart = (c: string) => /[A-Za-z_]/.test(c);
  const isIdent = (c: string) => /[A-Za-z0-9_]/.test(c);
  const isPathChar = (c: string) => /[A-Za-z0-9_/.-]/.test(c);
  const isDigit = (c: string) => c >= "0" && c <= "9";
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === ";") {
      toks.push({ t: "p", v: ";" });
      i++;
      continue;
    }
    if (c === '"') {
      // string literal
      let j = i + 1;
      let buf = "";
      while (j < s.length) {
        const d = s[j];
        if (d === "\\" && j + 1 < s.length) {
          const n = s[j + 1];
          buf += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
          continue;
        }
        if (d === '"') break;
        buf += d;
        j++;
      }
      toks.push({ t: "str", v: buf });
      i = j + 1;
      continue;
    }
    if (c === "$") {
      // path binding: $/a/b
      let j = i + 1;
      let buf = "";
      if (s[j] === "/") {
        j++;
      }
      while (j < s.length && isPathChar(s[j])) {
        buf += s[j];
        j++;
      }
      toks.push({ t: "path", v: buf });
      i = j;
      continue;
    }
    if (isDigit(c) || (c === "-" && isDigit(s[i + 1]) && (toks.length === 0 || toks[toks.length - 1].t === "p"))) {
      let j = i + 1;
      let buf = c;
      while (j < s.length && (isDigit(s[j]) || s[j] === ".")) {
        buf += s[j];
        j++;
      }
      toks.push({ t: "num", v: parseFloat(buf) });
      i = j;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      let buf = c;
      while (j < s.length && isIdent(s[j])) {
        buf += s[j];
        j++;
      }
      if (buf === "true") toks.push({ t: "true" });
      else if (buf === "false") toks.push({ t: "false" });
      else if (buf === "null") toks.push({ t: "null" });
      else toks.push({ t: "ident", v: buf });
      i = j;
      continue;
    }
    if (c === "_") {
      // standalone placeholder
      let j = i + 1;
      if (j >= s.length || !isIdent(s[j])) {
        toks.push({ t: "under" });
        i = j;
        continue;
      }
    }
    if ("(){}[],=:".includes(c)) {
      toks.push({ t: "p", v: c as any });
      i++;
      continue;
    }
    throw new Error(`A2UI Express: unexpected character "${c}" at ${i}`);
  }
  return toks;
}

// ── AST ───────────────────────────────────────────────────────────────────────

type Expr =
  | { kind: "lit"; value: JsonValue }
  | { kind: "path"; path: string }
  | { kind: "var"; name: string }
  | { kind: "under" }
  | { kind: "call"; name: string; args: Arg[] };

interface Arg {
  keyword?: string;
  value: Expr;
}
type Statement =
  | { kind: "data"; path: string; value: Expr }
  | { kind: "var"; name: string; value: Expr };

// ── Parser ────────────────────────────────────────────────────────────────────

class Parser {
  private pos = 0;
  constructor(private toks: Tok[]) {}
  private peek(): Tok | undefined {
    return this.toks[this.pos];
  }
  private next(): Tok | undefined {
    return this.toks[this.pos++];
  }
  private expectP(v: string): void {
    const t = this.next();
    if (!t || t.t !== "p" || t.v !== v) throw new Error(`A2UI Express: expected "${v}"`);
  }
  private at(v: string): boolean {
    const t = this.peek();
    return !!t && t.t === "p" && t.v === v;
  }

  parseProgram(): Statement[] {
    const stmts: Statement[] = [];
    while (true) {
      // skip separators
      while (this.at(";")) this.next();
      if (this.pos >= this.toks.length) break;
      stmts.push(this.parseStatement());
    }
    return stmts;
  }

  private parseStatement(): Statement {
    const t = this.peek()!;
    if (t.t === "path") {
      this.next();
      this.expectP("=");
      return { kind: "data", path: t.v, value: this.parseExpr() };
    }
    if (t.t === "ident") {
      // var assignment if followed by '='
      const look = this.toks[this.pos + 1];
      if (look && look.t === "p" && look.v === "=") {
        this.next(); // ident
        this.expectP("=");
        return { kind: "var", name: t.v, value: this.parseExpr() };
      }
      // otherwise a bare call expression is not allowed at top level
      throw new Error(`A2UI Express: top-level statement must be an assignment`);
    }
    throw new Error(`A2UI Express: unexpected token at statement start`);
  }

  private parseExpr(): Expr {
    const t = this.peek()!;
    if (!t) throw new Error("A2UI Express: unexpected end of input");
    if (t.t === "str") {
      this.next();
      return { kind: "lit", value: t.v };
    }
    if (t.t === "num") {
      this.next();
      return { kind: "lit", value: t.v };
    }
    if (t.t === "true" || t.t === "false" || t.t === "null") {
      this.next();
      return { kind: "lit", value: t.t === "true" ? true : t.t === "false" ? false : null };
    }
    if (t.t === "path") {
      this.next();
      return { kind: "path", path: t.v };
    }
    if (t.t === "under") {
      this.next();
      return { kind: "under" };
    }
    if (t.t === "p" && t.v === "[") return this.parseArray();
    if (t.t === "p" && t.v === "{") return this.parseObject();
    if (t.t === "ident") {
      const name = t.v;
      this.next();
      if (this.at("(")) {
        this.next(); // (
        const args = this.parseArgs();
        this.expectP(")");
        return { kind: "call", name, args };
      }
      return { kind: "var", name };
    }
    throw new Error(`A2UI Express: unexpected token "${JSON.stringify(t)}"`);
  }

  private parseArgs(): Arg[] {
    const args: Arg[] = [];
    if (this.at(")")) return args;
    for (;;) {
      const t = this.peek()!;
      // keyword arg: ident '='
      const look = this.toks[this.pos + 1];
      if (t.t === "ident" && look?.t === "p" && look.v === "=") {
        const kw = t.v;
        this.next(); // ident
        this.expectP("=");
        args.push({ keyword: kw, value: this.parseExpr() });
      } else {
        args.push({ value: this.parseExpr() });
      }
      if (this.at(",")) {
        this.next();
        continue;
      }
      break;
    }
    return args;
  }

  private parseArray(): Expr {
    this.expectP("[");
    const value: JsonValue[] = [];
    if (!this.at("]")) {
      for (;;) {
        value.push(this.evalLiteralExpr(this.parseExpr()));
        if (this.at(",")) {
          this.next();
          continue;
        }
        break;
      }
    }
    this.expectP("]");
    return { kind: "lit", value };
  }

  private parseObject(): Expr {
    this.expectP("{");
    const value: Record<string, JsonValue> = {};
    if (!this.at("}")) {
      for (;;) {
        const k = this.next();
        if (!k || k.t !== "ident") throw new Error('A2UI Express: expected object key');
        this.expectP(":");
        value[k.v] = this.evalLiteralExpr(this.parseExpr());
        if (this.at(",")) {
          this.next();
          continue;
        }
        break;
      }
    }
    this.expectP("}");
    return { kind: "lit", value };
  }

  /** For use inside [] and {} where only literal-ish values are allowed. */
  private evalLiteralExpr(e: Expr): JsonValue {
    switch (e.kind) {
      case "lit":
        return e.value;
      case "path":
        return { "@path": e.path };
      case "call": {
        if (e.name === "Event") throw new Error("Event() is only valid as an action");
        const callArgs: Record<string, JsonValue> = {};
        for (const a of e.args) {
          if (a.keyword) callArgs[a.keyword] = this.evalLiteralExpr(a.value);
        }
        return { "@call": e.name, args: callArgs };
      }
      case "var":
        return e.name;
      default:
        throw new Error("A2UI Express: unexpected expression in literal position");
    }
  }
}

// ── Compiler ──────────────────────────────────────────────────────────────────

export interface CompileResult {
  ok: boolean;
  surface?: Surface;
  messages?: AgentToRendererMessage[];
  error?: string;
}

interface CompileCtx {
  catalog: A2uiCatalog;
  model: Record<string, JsonValue>;
  nodes: ComponentNode[];
  idCounter: number;
  errors: string[];
  varIds: Record<string, string>;
  nextId: () => string;
}

function orderedPropsFor(name: string, catalog: A2uiCatalog): string[] {
  const schema = catalog.components[name as keyof typeof catalog.components];
  if (!schema) return [];
  const shape = (schema as any).shape ?? {};
  return Object.keys(shape).filter((k) => k !== "component");
}

function isComponentCall(e: Expr, catalog: A2uiCatalog): boolean {
  return e.kind === "call" && !!catalog.components[(e as any).name as string];
}

/** Compile one component call to a node + its id. Registers nested components. */
function compileComponent(
  e: Extract<Expr, { kind: "call" }>,
  id: string,
  ctx: CompileCtx,
): string {
  const { catalog } = ctx;
  const name = e.name;
  const order = orderedPropsFor(name, catalog);
  const props: Record<string, any> = {};
  const pos: Expr[] = [];
  const kw: Record<string, Expr> = {};

  for (const arg of e.args) {
    if (arg.keyword) kw[arg.keyword] = arg.value;
    else pos.push(arg.value);
  }

  // Positional args map to the component's ordered input properties.
  let slot = 0;
  for (const arg of pos) {
    const target = order[slot];
    slot++;
    if (arg.kind === "under") continue; // skip this slot
    if (!target) {
      ctx.errors.push(`Component ${name}(${id}): too many positional args`);
      continue;
    }
    props[target] = resolveArg(arg, ctx);
  }
  // Keyword args override by name.
  for (const [k, v] of Object.entries(kw)) {
    props[k] = resolveArg(v, ctx);
  }

  const node: ComponentNode = { id, component: name };
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    (node as any)[k] = v;
  }
  ctx.nodes.push(node);
  return id;
}

/** Resolve a positional/keyword arg value to a property value. Nested
 *  components become child ids; Event()/formatCurrency() become actions/calls. */
function resolveArg(e: Expr, ctx: CompileCtx): any {
  switch (e.kind) {
    case "lit":
      return e.value;
    case "path":
      return { "@path": e.path };
    case "var": {
      const id = ctx.varIds[e.name];
      if (id) return id;
      ctx.errors.push(`Unknown variable "${e.name}"`);
      return undefined;
    }
    case "call":
      return resolveCall(e, ctx);
    case "under":
      return undefined;
    default:
      return undefined;
  }
}

function resolveCall(e: Extract<Expr, { kind: "call" }>, ctx: CompileCtx): any {
  const { name, args } = e;
  // Event(...) → action
  if (name === "Event") {
    const first = args[0]?.value;
    const evName = first && first.kind === "lit" ? (first.value as string) : undefined;
    const context: Record<string, DynamicValue> = {};
    const ctxArg = args.length >= 2 ? args[1].value : undefined;
    if (ctxArg && ctxArg.kind === "lit" && typeof ctxArg.value === "object" && ctxArg.value) {
      for (const [k, v] of Object.entries(ctxArg.value as Record<string, JsonValue>)) {
        context[k] = coerceDynamic(v);
      }
    }
    const event = { name: evName ?? "action", ...(Object.keys(context).length ? { context } : {}) };
    return { event } as Action;
  }
  // Action(...) → function call action
  if (name === "Action") {
    const fc = args[0]?.value;
    const callName = fc && fc.kind === "lit" ? (fc.value as string) : name;
    const args2: Record<string, JsonValue> = {};
    for (const a of args.slice(1)) {
      if (a.keyword && a.value.kind === "lit") args2[a.keyword] = a.value.value;
    }
    return { functionCall: { call: callName, args: args2 } } as Action;
  }
  // A catalog component → nested child; register and return its id.
  if (isComponentCall(e, ctx.catalog)) {
    const cid = ctx.nextId();
    compileComponent(e, cid, ctx);
    ctx.varIds[cid] = cid;
    return cid;
  }
  // A catalog function → a @call binding (renderer-only).
  if (getCatalogFunction(name)) {
    const callArgs: Record<string, JsonValue> = {};
    for (const a of args) {
      if (a.keyword) callArgs[a.keyword] = resolveArg(a.value, ctx) as JsonValue;
    }
    return { "@call": name, args: callArgs } as DynamicValue;
  }
  ctx.errors.push(`Unknown constructor "${name}" (not a catalog component or function)`);
  return undefined;
}

function coerceDynamic(v: JsonValue): DynamicValue {
  if (v && typeof v === "object" && ("@path" in v || "@call" in v)) return v as DynamicValue;
  return v;
}

/** Evaluate a data-binding RHS to a concrete value (resolving $ paths). */
function evalDataValue(e: Expr, ctx: CompileCtx): JsonValue {
  switch (e.kind) {
    case "lit":
      return e.value;
    case "path":
      return getByPath(ctx.model, e.path) ?? null;
    case "call": {
      const r = resolveCall(e, ctx);
      return r as JsonValue;
    }
    case "var":
      return getByPath(ctx.model, ctx.varIds[e.name] ?? e.name) ?? null;
    default:
      return null;
  }
}

export function compileA2ui(
  rawBlock: string,
  opts: { catalog?: A2uiCatalog; surfaceId?: string } = {},
): CompileResult {
  const catalog = opts.catalog ?? AUTOACCOUNTS_CATALOG;
  const surfaceId = opts.surfaceId ?? "surface-1";
  try {
    const stmts = new Parser(tokenize(normalizeLogicalLines(rawBlock))).parseProgram();

    const ctx: CompileCtx = {
      catalog,
      model: {},
      nodes: [],
      idCounter: 1,
      errors: [],
      varIds: {},
      nextId: () => "c" + (ctx.idCounter++),
    };

    // 1) data-model bindings first (later may reference earlier via $ paths).
    for (const s of stmts) {
      if (s.kind === "data") ctx.model = setPath(ctx.model, s.path, evalDataValue(s.value, ctx));
    }
    // 2a) pre-register every component var id so forward references resolve
    // (a component may reference one declared later, e.g. root -> child).
    for (const s of stmts) {
      if (s.kind === "var" && s.value.kind === "call" && isComponentCall(s.value, catalog)) {
        ctx.varIds[s.name] = s.name;
      }
    }
    // 2b) compile components in declaration order.
    for (const s of stmts) {
      if (s.kind !== "var") continue;
      if (s.value.kind === "call" && isComponentCall(s.value, catalog)) {
        compileComponent(s.value, s.name, ctx);
        ctx.varIds[s.name] = s.name;
      }
    }

    // Root must be the component assigned to `root`.
    const rootId = ctx.varIds["root"];
    if (!rootId || !ctx.nodes.find((n) => n.id === rootId)) {
      return { ok: false, error: "A2UI surface must define a `root` component." };
    }

    // 3) validate every node against the catalog + check child refs exist.
    const ids = new Set(ctx.nodes.map((n) => n.id));
    for (const node of ctx.nodes) {
      const res = validateComponentNode(node, catalog);
      if (!res.ok) ctx.errors.push(`[${node.id}] ${res.errors.join("; ")}`);
      for (const ref of collectChildRefs(node)) {
        if (!ids.has(ref)) ctx.errors.push(`[${node.id}] references unknown child "${ref}"`);
      }
    }
    if (ctx.errors.length) {
      return { ok: false, error: ctx.errors.join("; ") };
    }

    const surface: Surface = {
      surfaceId,
      catalogId: catalog.catalogId,
      components: ctx.nodes,
      dataModel: ctx.model,
    };
    const messages: AgentToRendererMessage[] = [
      { version: "1.0", createSurface: { surfaceId, catalogId: catalog.catalogId } },
      { version: "1.0", updateComponents: { surfaceId, components: ctx.nodes } },
      {
        version: "1.0",
        updateDataModel: { surfaceId, path: "/", value: ctx.model as JsonValue },
      },
    ];
    return { ok: true, surface, messages };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function setPath(model: Record<string, JsonValue>, path: string, value: JsonValue) {
  const parts = path.replace(/^\//, "").split("/");
  const next = { ...model };
  let cur: any = next;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = (cur[parts[i]] && typeof cur[parts[i]] === "object" && !Array.isArray(cur[parts[i]])
      ? cur[parts[i]]
      : {}) as any;
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return next;
}

function collectChildRefs(node: ComponentNode): string[] {
  const refs: string[] = [];
  if (typeof node.child === "string") refs.push(node.child);
  if (Array.isArray(node.children)) refs.push(...node.children);
  return refs;
}

// ── Skill + extraction helpers ────────────────────────────────────────────────

/** Pull `<a2ui>...</a2ui>` blocks out of model text; the rest is prose. */
export function extractA2uiBlocks(text: string): { prose: string; blocks: string[] } {
  const blocks: string[] = [];
  let prose = text;
  const re = /<a2ui>([\s\S]*?)<\/a2ui>/g;
  const m = text.match(re);
  if (m) {
    blocks.push(...m.map((b) => b.replace(/^<a2ui>/, "").replace(/<\/a2ui>$/, "").trim()));
    prose = text.replace(re, "").replace(/\n{3,}/g, "\n\n").trim();
  }
  return { prose, blocks };
}

/** Compile every `<a2ui>` block; returns the first successful surface. */
export function compileText(
  text: string,
  opts: { catalog?: A2uiCatalog; surfaceId?: string } = {},
): { surface?: Surface; messages?: AgentToRendererMessage[]; error?: string } {
  const { blocks } = extractA2uiBlocks(text);
  if (blocks.length === 0) return {};
  let lastError = "";
  for (let i = 0; i < blocks.length; i++) {
    const r = compileA2ui(blocks[i], {
      catalog: opts.catalog,
      surfaceId: opts.surfaceId ?? `surface-${i + 1}`,
    });
    if (r.ok) return { surface: r.surface, messages: r.messages, error: r.error };
    lastError = r.error ?? "unknown error";
  }
  return { error: lastError };
}

/** Build the system-prompt snippet that teaches the model the catalog + grammar. */
export function buildA2uiSkill(catalog: A2uiCatalog = AUTOACCOUNTS_CATALOG): string {
  const signatures = Object.keys(catalog.components).map((name) => {
    const schema = catalog.components[name as keyof typeof catalog.components];
    const shape = (schema as any).shape ?? {};
    const keys = Object.keys(shape).filter((k) => k !== "component");
    const sig = keys
      .map((k) => {
        const opt = (schema as any).safeParse({ component: name, [k]: undefined });
        return opt ? `${k}?` : k;
      })
      .join(", ");
    return `  ${name}(${sig})`;
  });
  const fns = catalog.functions
    .map((f) => `  ${f.name} — ${f.description} (${f.allowedCallers})`)
    .join("\n");
  return `${catalog.instructions}\n\nComponent signatures:\n${signatures.join(
    "\n",
  )}\n\nFunctions:\n${fns}\n\nEmit the surface between <a2ui> and </a2ui> tags, and say nothing else about the UI in prose.`;
}
