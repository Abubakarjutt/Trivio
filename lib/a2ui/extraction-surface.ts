// Turns an ExtractionResult into an A2UI review surface: an editable form of the
// extracted invoice fields (each field bound to a data-model path, each with its
// extraction confidence shown), plus a "Submit" button that fires a
// `submit_extraction` event. Submitting is a CONFIRM step — the data is NOT
// written until the user approves (see server/services/chat-approval.ts).
//
// This is a programmatic builder (not model-generated), so it emits the wire
// messages directly. It is pure and framework-free, so it is unit-testable.
import type {
  AgentToRendererMessage,
  ComponentNode,
  JsonValue,
  Surface,
} from "./protocol";
import { AUTOACCOUNTS_CATALOG_ID, validateComponentNode } from "./catalog";
import type { ExtractionResult } from "@/server/services/extraction.service";

export interface ExtractionSurfaceOptions {
  surfaceId?: string;
  /** ISO 4217 code for the money fields; falls back to the result's currency. */
  currency?: string;
}

export interface ExtractionSurface {
  surface: Surface;
  messages: AgentToRendererMessage[];
}

// Field groups: which widget each extracted field gets.
const TEXT_FIELDS = ["supplierName", "supplierEmail", "invoiceNumber", "currency", "notes"] as const;
const DATE_FIELDS = ["invoiceDate", "dueDate"] as const;
const MONEY_FIELDS = ["subtotal", "taxAmount", "totalAmount"] as const;

const LABELS: Record<string, string> = {
  supplierName: "Supplier",
  supplierEmail: "Supplier email",
  invoiceNumber: "Invoice number",
  invoiceDate: "Invoice date",
  dueDate: "Due date",
  subtotal: "Subtotal",
  taxAmount: "Tax",
  totalAmount: "Total",
  currency: "Currency",
  notes: "Notes",
};

function confPct(confidence: Record<string, number>, key: string): number | undefined {
  const c = confidence[key];
  return typeof c === "number" && Number.isFinite(c) ? Math.round(c * 100) : undefined;
}

/**
 * Build the editable review surface for an extraction result. Every input is
 * bound to a `/invoice/<field>` path and carries its extraction confidence as a
 * caption. Returns the full surface plus the agent→renderer messages.
 */
export function extractionToSurface(
  result: ExtractionResult,
  opts: ExtractionSurfaceOptions = {},
): ExtractionSurface {
  const surfaceId = opts.surfaceId ?? "extraction-review";
  const currency = opts.currency ?? result.currency ?? "USD";

  const invoice: Record<string, JsonValue> = {};
  for (const k of [...TEXT_FIELDS, ...DATE_FIELDS, ...MONEY_FIELDS]) {
    const raw = (result as unknown as Record<string, unknown>)[k];
    invoice[k] = raw === undefined ? null : (raw as JsonValue);
  }
  invoice.confidence = result.confidence ?? {};
  const dataModel: Record<string, JsonValue> = { invoice };

  const nodes: ComponentNode[] = [];
  const bodyChildren: string[] = [];

  // Title
  nodes.push({ id: "title", component: "Text", text: "Review extracted fields", variant: "title" });
  bodyChildren.push("title");

  const pushField = (key: string, component: "TextField" | "NumberInput" | "DatePicker", money?: boolean) => {
    const path = `/invoice/${key}`;
    const inputId = `in_${key}`;
    const input: ComponentNode = {
      id: inputId,
      component,
      label: LABELS[key] ?? key,
      path,
      value: { "@path": path },
      ...(money ? { currency, step: 0.01 } : {}),
    };
    nodes.push(input);

    const pct = confPct(result.confidence, key);
    if (pct !== undefined) {
      const confId = `conf_${key}`;
      nodes.push({
        id: confId,
        component: "Text",
        text: `${pct}% confidence`,
        variant: "caption",
      });
      nodes.push({ id: `row_${key}`, component: "Row", children: [inputId, confId], gap: 8, wrap: true });
      bodyChildren.push(`row_${key}`);
    } else {
      bodyChildren.push(inputId);
    }
  };

  for (const k of TEXT_FIELDS) pushField(k, "TextField");
  for (const k of DATE_FIELDS) pushField(k, "DatePicker");
  for (const k of MONEY_FIELDS) pushField(k, "NumberInput", true);

  // Submit button — a confirm step, not a write.
  nodes.push({ id: "submit_label", component: "Text", text: "Submit for approval" });
  nodes.push({
    id: "submit",
    component: "Button",
    child: "submit_label",
    variant: "primary",
    action: { event: { name: "submit_extraction", userMessage: "Approve and save the extracted invoice" } },
  });
  bodyChildren.push("submit");

  // Body column + root card.
  nodes.push({ id: "body", component: "Column", children: bodyChildren });
  nodes.push({ id: "root", component: "Card", child: "body" });

  const surface: Surface = {
    surfaceId,
    catalogId: AUTOACCOUNTS_CATALOG_ID,
    components: nodes,
    dataModel,
  };
  const messages: AgentToRendererMessage[] = [
    { version: "1.0", createSurface: { surfaceId, catalogId: AUTOACCOUNTS_CATALOG_ID } },
    { version: "1.0", updateComponents: { surfaceId, components: nodes } },
    { version: "1.0", updateDataModel: { surfaceId, path: "/", value: dataModel as JsonValue } },
  ];
  return { surface, messages };
}

/**
 * Assert the builder only ever produces catalog-valid nodes (the guardrail
 * applied to ourselves, not just to the model). Throws on the first violation.
 */
export function assertExtractionSurfaceValid(surface: Surface): void {
  for (const node of surface.components) {
    const r = validateComponentNode(node);
    if (!r.ok) throw new Error(`extraction-surface: invalid node ${node.id}: ${r.errors.join("; ")}`);
  }
  const ids = new Set(surface.components.map((n) => n.id));
  const root = surface.components.find((n) => n.id === "root");
  if (!root) throw new Error("extraction-surface: missing root node");
  const refs: string[] = [];
  const collect = (n: ComponentNode) => {
    if (typeof n.child === "string") refs.push(n.child);
    if (Array.isArray(n.children)) refs.push(...n.children);
  };
  for (const n of surface.components) {
    collect(n);
    for (const ref of refs) if (!ids.has(ref)) throw new Error(`extraction-surface: unknown child ${ref}`);
  }
}
