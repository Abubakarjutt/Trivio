// A2UI wire protocol — self-contained, protocol-conformant stand-in.
//
// This mirrors the official A2UI v1.0 shape (`@a2ui/web_core`) closely enough
// that swapping to the real packages is mechanical: the message union, the
// component envelope, the `@path`/`@call` dynamic bindings, and the
// `createSurface`/`updateComponents`/`updateDataModel`/`deleteSurface` +
// `action` envelopes are all the same. See docs/A2UI.md and
// docs/adr/0001-adopt-a2ui-for-ai-chat.md.
//
// Why a stand-in: this environment has no registry access to install
// `@a2ui/*`. The shapes below are a faithful, dependency-free subset so the
// agent side (compiler/validator) and renderer can be built and tested today,
// behind the A2UI_ENABLED flag.

export const A2UI_VERSION = "1.0" as const;

/** A JSON value carried in the data model or component properties. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * A dynamic property value. It is either a literal (any JsonValue), a
 * data-model binding `{"@path": "/foo/bar"}`, or a function call
 * `{"@call": "formatCurrency", args: {...}}` (renderer-only, e.g. currency
 * formatting). This is how a component stays bound to live data.
 */
export interface PathBinding {
  "@path": string;
}
export interface FunctionCall {
  "@call": string;
  args?: Record<string, JsonValue>;
}
export type DynamicValue = JsonValue | PathBinding | FunctionCall;

export function isPathBinding(v: unknown): v is PathBinding {
  return typeof v === "object" && v !== null && "@path" in v && typeof (v as any)["@path"] === "string";
}
export function isFunctionCall(v: unknown): v is FunctionCall {
  return typeof v === "object" && v !== null && "@call" in v;
}

/** A user gesture on a component. Starts a new agent turn (an "event"). */
export interface EventAction {
  event: {
    name: string;
    context?: Record<string, DynamicValue>;
    /** Optional human-readable description of the gesture. */
    userMessage?: string;
  };
}
/** Runs catalog logic on the renderer or agent without a new agent turn. */
export interface FunctionAction {
  functionCall: {
    call: string;
    args?: Record<string, JsonValue>;
  };
}
export type Action = EventAction | FunctionAction;

/**
 * One node in a surface's flat component list. `child`/`children` reference
 * other nodes by id; the renderer resolves the tree starting at "root".
 * Property values may be literal, a `@path` binding, or a `@call`.
 */
export interface ComponentNode {
  id: string;
  component: string;
  child?: string;
  children?: string[];
  [prop: string]: DynamicValue | string | string[] | Action | undefined;
}

// ── Agent → Renderer ──────────────────────────────────────────────────────────

export interface CreateSurfaceMessage {
  version: typeof A2UI_VERSION;
  createSurface: {
    surfaceId: string;
    catalogId: string;
    components?: ComponentNode[];
    dataModel?: Record<string, JsonValue>;
  };
}
export interface UpdateComponentsMessage {
  version: typeof A2UI_VERSION;
  updateComponents: {
    surfaceId: string;
    components: ComponentNode[];
  };
}
export interface UpdateDataModelMessage {
  version: typeof A2UI_VERSION;
  updateDataModel: {
    surfaceId: string;
    path: string;
    value: JsonValue;
  };
}
export interface DeleteSurfaceMessage {
  version: typeof A2UI_VERSION;
  deleteSurface: { surfaceId: string };
}

export type AgentToRendererMessage =
  | CreateSurfaceMessage
  | UpdateComponentsMessage
  | UpdateDataModelMessage
  | DeleteSurfaceMessage;

// ── Renderer → Agent ──────────────────────────────────────────────────────────

export interface ActionMessage {
  version: typeof A2UI_VERSION;
  action: {
    name: string;
    surfaceId: string;
    sourceComponentId: string;
    timestamp: string;
    context: Record<string, JsonValue>;
  };
}

/** The fully-resolved, client-side state of one surface. */
export interface Surface {
  surfaceId: string;
  catalogId: string;
  components: ComponentNode[];
  dataModel: Record<string, JsonValue>;
}

/**
 * Apply a single agent→renderer message to a surface's state (create/update).
 * Pure and framework-free, so it is trivially unit-testable. This is the
 * `MessageProcessor` the real client would hold per-conversation.
 */
export function applyMessage(state: Surface, msg: AgentToRendererMessage): Surface {
  if ("createSurface" in msg) {
    const c = msg.createSurface;
    return {
      surfaceId: c.surfaceId,
      catalogId: c.catalogId,
      components: c.components ?? [],
      dataModel: c.dataModel ?? {},
    };
  }
  if ("deleteSurface" in msg) {
    if (state.surfaceId === msg.deleteSurface.surfaceId) {
      return { ...state, components: [], dataModel: {} };
    }
    return state;
  }
  if ("updateComponents" in msg) {
    return { ...state, components: [...state.components, ...msg.updateComponents.components] };
  }
  if ("updateDataModel" in msg) {
    return {
      ...state,
      dataModel: setByPath(state.dataModel, msg.updateDataModel.path, msg.updateDataModel.value),
    };
  }
  return state;
}

/** Set a value at a slash-delimited path, creating intermediate objects. */
export function setByPath(
  model: Record<string, JsonValue>,
  path: string,
  value: JsonValue,
): Record<string, JsonValue> {
  const clean = path.replace(/^\//, "");
  if (clean === "" || clean === "/") return { ...model, ...coerceObject(value) };
  const parts = clean.split("/");
  const next: Record<string, JsonValue> = { ...model };
  let cur = next;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const existing = cur[key];
    cur[key] = (typeof existing === "object" && existing !== null && !Array.isArray(existing)
      ? existing
      : {}) as Record<string, JsonValue>;
    cur = cur[key] as Record<string, JsonValue>;
  }
  cur[parts[parts.length - 1]] = value;
  return next;
}

/** Read a value at a slash-delimited path (used to resolve bindings). */
export function getByPath(model: Record<string, JsonValue>, path: string): JsonValue | undefined {
  const parts = path.replace(/^\//, "").split("/");
  let cur: JsonValue | undefined = model;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, JsonValue>)[part];
  }
  return cur;
}

function coerceObject(v: JsonValue): Record<string, JsonValue> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, JsonValue>;
  return {};
}
