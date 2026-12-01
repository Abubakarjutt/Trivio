// A2UI Express compiler tests: compact DSL -> validated wire messages.
// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  compileText,
  compileA2ui,
  extractA2uiBlocks,
  buildA2uiSkill,
} from "@/lib/a2ui/express";

describe("extractA2uiBlocks", () => {
  it("splits prose from a single <a2ui> block", () => {
    const { prose, blocks } = extractA2uiBlocks(
      'before <a2ui>\nroot = Text(text="hi")\n</a2ui> after'
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain('root = Text(text="hi")');
    expect(prose).toContain("before");
    expect(prose).toContain("after");
  });

  it("returns no blocks when there is no surface", () => {
    expect(extractA2uiBlocks("just prose").blocks).toHaveLength(0);
  });
});

describe("compileText", () => {
  it("returns nothing when there is no <a2ui> block", () => {
    const r = compileText("Just a sentence, no UI.");
    expect(r.surface).toBeUndefined();
    expect(r.error).toBeUndefined();
  });

  it("compiles a layout + data binding into a surface", () => {
    const src = [
      "Here is the review.",
      "<a2ui>",
      "$/invoice/total = 99",
      "root = Column(children=[label])",
      'label = Text(text="Total")',
      "</a2ui>",
    ].join("\n");
    const r = compileText(src);
    expect(r.surface).toBeDefined();
    expect(r.error).toBeUndefined();
    const comps = r.surface!.components;
    const root = comps.find((n) => n.id === "root")!;
    expect(root.component).toBe("Column");
    expect(root.children).toEqual(["label"]);
    const label = comps.find((n) => n.id === "label")!;
    expect(label.component).toBe("Text");
    expect(label.text).toBe("Total");
    expect(r.surface!.dataModel).toEqual({ invoice: { total: 99 } });
  });

  it("emits createSurface + updateComponents + updateDataModel", () => {
    const r = compileText('<a2ui>\nroot = Text(text="hi")\n</a2ui>');
    expect(r.messages).toHaveLength(3);
    expect("createSurface" in r.messages![0]).toBe(true);
    expect("updateComponents" in r.messages![1]).toBe(true);
    expect("updateDataModel" in r.messages![2]).toBe(true);
  });

  it("compiles a Button event action (confirm-before-write)", () => {
    const src = [
      "<a2ui>",
      'root = Button(child=lbl, action=Event("submit_extraction"))',
      'lbl = Text(text="Save")',
      "</a2ui>",
    ].join("\n");
    const r = compileText(src);
    expect(r.surface).toBeDefined();
    const btn = r.surface!.components.find((n) => n.id === "root")!;
    expect(btn.component).toBe("Button");
    expect((btn as any).action).toEqual({ event: { name: "submit_extraction" } });
  });

  it("compiles a renderer-only function call to a @call binding", () => {
    const src = [
      "<a2ui>",
      'root = Text(text=formatCurrency(value=1234.5, currency="USD"))',
      "</a2ui>",
    ].join("\n");
    const r = compileText(src);
    expect(r.surface).toBeDefined();
    const node = r.surface!.components.find((n) => n.id === "root")!;
    expect((node as any).text).toEqual({
      "@call": "formatCurrency",
      args: { value: 1234.5, currency: "USD" },
    });
  });
});

describe("compileA2ui guardrails", () => {
  it("requires a `root` component", () => {
    const r = compileA2ui('c1 = Text(text="x")');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/root/);
  });

  it("rejects an unknown constructor (not in the catalog)", () => {
    const r = compileA2ui('root = Card(child=Bogus("x"))');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Unknown constructor/);
  });

  it("rejects a dangling child reference", () => {
    const r = compileA2ui("root = Column(children=[ghost])");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unknown child/);
  });
});

describe("buildA2uiSkill", () => {
  it("lists component signatures and the formatCurrency function", () => {
    const skill = buildA2uiSkill();
    expect(skill).toContain("Card(");
    expect(skill).toContain("Button(");
    expect(skill).toContain("formatCurrency");
    expect(skill).toContain("<a2ui>");
  });
});
