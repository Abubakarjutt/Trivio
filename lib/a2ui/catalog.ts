// The AutoAccounts A2UI catalog — the guardrail.
//
// A catalog is the contract between the agent and the renderer: the UI
// components and functions the model is allowed to emit, plus the prompt
// `instructions` added to the system prompt. The agent may ONLY send
// component types/properties the renderer knows — never raw HTML/CSS/scripts
// (see docs/A2UI.md "Catalogs"). We keep the standard layout widgets
// (Column/Row/Text/Button) and add the input widgets an accounting surface
// needs, plus a renderer-only `formatCurrency` function.
//
// Built with `zod` + `zod-to-json-schema` (already dependencies) so the same
// definition drives both the model prompt and server-side validation.

import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { formatCurrency as fmtCurrency } from "@/lib/utils";

export const AUTOACCOUNTS_CATALOG_ID =
  "https://trivio.app/catalogs/autoaccounts/v1/catalog.json";

// ── Component property schemas ────────────────────────────────────────────────
// `binding` accepts a literal, a `{"@path": "..."}` data binding, or a
// `{"@call": "...", args}` renderer function call — the three A2UI dynamic
// value forms. `text`/`label` use it; numeric/date fields use literal + binding.

const pathBinding = z
  .object({ "@path": z.string().min(1) })
  .strict();
const functionCall = z
  .object({ "@call": z.string().min(1), args: z.record(z.unknown()).optional() })
  .strict();

/** A value that may be a literal, a path binding, or a function call. */
export const binding = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  pathBinding,
  functionCall,
]);
export const dynamicText = z.union([z.string(), pathBinding, functionCall]);
export const dynamicNumber = z.union([z.number(), z.string(), pathBinding]);

export const componentSchemas = {
  Card: z
    .object({
      component: z.literal("Card"),
      child: z.string().optional(),
      children: z.array(z.string()).optional(),
      /** Small caption shown above the card body. */
      title: dynamicText.optional(),
      /** Subtle tone hint, e.g. "confidence". */
      variant: z.enum(["default", "muted"]).optional(),
    })
    .strict(),

  Column: z
    .object({
      component: z.literal("Column"),
      child: z.string().optional(),
      children: z.array(z.string()).optional(),
    })
    .strict(),

  Row: z
    .object({
      component: z.literal("Row"),
      child: z.string().optional(),
      children: z.array(z.string()).optional(),
      /** Whether children wrap (default true). */
      wrap: z.boolean().optional(),
      /** Column gap in px. */
      gap: z.number().optional(),
    })
    .strict(),

  Text: z
    .object({
      component: z.literal("Text"),
      text: dynamicText,
      variant: z.enum(["body", "caption", "title", "label"]).optional(),
    })
    .strict(),

  /** A labelled text field bound to a data-model path; edits stay local. */
  TextField: z
    .object({
      component: z.literal("TextField"),
      label: dynamicText.optional(),
      value: binding,
      /** The data-model path the field reads/writes when omitted it is derived. */
      path: z.string().optional(),
      placeholder: z.string().optional(),
    })
    .strict(),

  /** A labelled numeric field (amounts, quantities, dates-as-number). */
  NumberInput: z
    .object({
      component: z.literal("NumberInput"),
      label: dynamicText.optional(),
      value: dynamicNumber,
      path: z.string().optional(),
      step: z.number().optional(),
      /** Renderer-only currency hint for display, e.g. "USD". */
      currency: z.string().optional(),
    })
    .strict(),

  /** A labelled date field bound to a data-model path. */
  DatePicker: z
    .object({
      component: z.literal("DatePicker"),
      label: dynamicText.optional(),
      value: dynamicNumber, // ISO "YYYY-MM-DD"
      path: z.string().optional(),
    })
    .strict(),

  /** A button that fires an event (new agent turn) or a function. */
  Button: z
    .object({
      component: z.literal("Button"),
      child: z.string(),
      variant: z.enum(["default", "primary", "secondary", "outline", "destructive"]).optional(),
      action: z
        .union([
          z.object({
            event: z.object({
              name: z.string().min(1),
              context: z.record(z.union([binding, z.record(z.unknown())])).optional(),
              userMessage: z.string().optional(),
            }),
          }),
          z.object({
            functionCall: z.object({
              call: z.string().min(1),
              args: z.record(z.unknown()).optional(),
            }),
          }),
        ])
        .optional(),
    })
    .strict(),
} as const;

export type ComponentName = keyof typeof componentSchemas;

// ── Functions ─────────────────────────────────────────────────────────────────

export interface CatalogFunction {
  name: string;
  description: string;
  /** Who may invoke it. */
  allowedCallers: "rendererOnly" | "agentOnly" | "rendererOrAgent";
  /** Renderer-only functions execute locally and never trigger a new turn. */
  renderer: (args: Record<string, unknown>) => string | number | null;
}

export const CATALOG_FUNCTIONS: CatalogFunction[] = [
  {
    name: "formatCurrency",
    description: "Format a number as a currency string for display (renderer-only).",
    allowedCallers: "rendererOnly",
    renderer: (args) => {
      const v = args.value;
      const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
      if (Number.isNaN(n)) return null;
      return fmtCurrency(n, (args.currency as string) || "USD");
    },
  },
];

export function getCatalogFunction(name: string): CatalogFunction | undefined {
  return CATALOG_FUNCTIONS.find((f) => f.name === name);
}

// ── Instructions (added to the agent system prompt) ───────────────────────────

export const CATALOG_INSTRUCTIONS = `When a visual, interactive surface would help (reviewing extracted fields, a
match grid, a form to confirm), emit it in an A2UI block between literal
sentinel tags:

  <a2ui>
  <the A2UI Express block>
  </a2ui>

Available components (only these; never raw HTML/CSS):
- Card(child?) / Column(child?) / Row(child?) — layout.
- Text(text, variant?) — a label or value.
- TextField(label?, value, path?) — an editable text field bound to a data path.
- NumberInput(label?, value, path?, currency?) — an editable number field.
- DatePicker(label?, value, path?) — an editable date field (value is "YYYY-MM-DD").
- Button(child, variant?, action?) — a button; action is an event that asks the
  agent to do something next (e.g. "submit_extraction").
Functions:
- formatCurrency(value, currency?) — renderer-only; formats a number as currency.
Data bindings use absolute paths prefixed with '$' (e.g. $/invoice/total). A
field's \`path\` is where its value is read/written in the data model.
Confirming a change is an event, not a write: nothing is saved until the user
approves. Keep surfaces small and focused.`;

// ── Catalog object + JSON schema export ───────────────────────────────────────

export interface A2uiCatalog {
  catalogId: string;
  protocolVersion: "1.0";
  components: Record<string, z.ZodTypeAny>;
  functions: CatalogFunction[];
  instructions: string;
}

export const AUTOACCOUNTS_CATALOG: A2uiCatalog = {
  catalogId: AUTOACCOUNTS_CATALOG_ID,
  protocolVersion: "1.0",
  components: componentSchemas,
  functions: CATALOG_FUNCTIONS,
  instructions: CATALOG_INSTRUCTIONS,
};

/**
 * The JSON-Schema view of the catalog (used for the model prompt and to
 * document the contract). Component schemas use `.strict()`, so unknown
 * properties are rejected — that is the allowlist guardrail in schema form.
 */
export function catalogJsonSchema(): Record<string, unknown> {
  const components: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(componentSchemas)) {
    components[name] = zodToJsonSchema(schema as z.ZodTypeAny, { $refStrategy: "none" });
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: AUTOACCOUNTS_CATALOG_ID,
    catalogId: AUTOACCOUNTS_CATALOG_ID,
    protocolVersion: "1.0",
    components,
    functions: CATALOG_FUNCTIONS.map((f) => ({
      name: f.name,
      description: f.description,
      allowedCallers: f.allowedCallers,
    })),
    instructions: CATALOG_INSTRUCTIONS,
  };
}

/** Validate one component node against the catalog (the allowlist guardrail). */
export function validateComponentNode(
  node: { id?: string; component?: string; [k: string]: unknown },
  catalog: A2uiCatalog = AUTOACCOUNTS_CATALOG,
): { ok: true } | { ok: false; errors: string[] } {
  const name = node.component;
  const schema = name ? catalog.components[name as ComponentName] : undefined;
  if (!schema) {
    return { ok: false, errors: [`Unknown component "${String(name)}" not in catalog.`] };
  }
  const { id: _ignoredId, ...rest } = node;
  const result = schema.safeParse(rest);
  if (result.success) return { ok: true };
  return {
    ok: false,
    errors: result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
  };
}
