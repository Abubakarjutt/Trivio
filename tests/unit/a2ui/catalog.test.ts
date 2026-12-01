// Catalog guardrail tests: the model may only emit catalog-approved shapes.
// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  validateComponentNode,
  catalogJsonSchema,
  getCatalogFunction,
  AUTOACCOUNTS_CATALOG,
} from "@/lib/a2ui/catalog";

describe("catalog guardrail (validateComponentNode)", () => {
  it("accepts a well-formed Text node", () => {
    const r = validateComponentNode({ id: "c1", component: "Text", text: "Hello" });
    expect(r.ok).toBe(true);
  });

  it("rejects an unknown component (the allowlist)", () => {
    const r = validateComponentNode({ id: "c1", component: "Bogus" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/Unknown component/);
  });

  it("rejects unknown properties (schemas are .strict())", () => {
    const r = validateComponentNode({ id: "c1", component: "Card", title: "x", extra: 1 });
    expect(r.ok).toBe(false);
  });

  it("rejects a wrong-typed required prop (Text.text must be text/binding/call)", () => {
    const r = validateComponentNode({ id: "c1", component: "Text", text: 5 });
    expect(r.ok).toBe(false);
  });

  it("accepts a @path binding for a field value", () => {
    const r = validateComponentNode({
      id: "c1",
      component: "TextField",
      value: { "@path": "/invoice/total" },
      path: "/invoice/total",
    });
    expect(r.ok).toBe(true);
  });

  it("accepts a @call function binding for display", () => {
    const r = validateComponentNode({
      id: "c1",
      component: "Text",
      text: { "@call": "formatCurrency", args: { value: 10, currency: "USD" } },
    });
    expect(r.ok).toBe(true);
  });
});

describe("catalog functions", () => {
  it("resolves formatCurrency as renderer-only", () => {
    const fn = getCatalogFunction("formatCurrency");
    expect(fn).toBeDefined();
    expect(fn!.allowedCallers).toBe("rendererOnly");
  });

  it("formats a number via the renderer", () => {
    const fn = getCatalogFunction("formatCurrency")!;
    const out = fn.renderer({ value: 1234.5, currency: "USD" });
    expect(typeof out).toBe("string");
    expect(out).toContain("1,234.50");
  });
});

describe("catalogJsonSchema", () => {
  it("exposes every component under a 2020-12 schema + the function list", () => {
    const schema = catalogJsonSchema() as {
      $schema: string;
      components: Record<string, unknown>;
      functions: { name: string }[];
    };
    expect(schema.$schema).toMatch(/2020-12/);
    expect(schema.components).toHaveProperty("Text");
    expect(schema.components).toHaveProperty("Button");
    expect(schema.functions.map((f) => f.name)).toContain("formatCurrency");
  });

  it("has a non-empty instruction block", () => {
    expect(AUTOACCOUNTS_CATALOG.instructions.length).toBeGreaterThan(50);
  });
});
