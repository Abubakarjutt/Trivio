// Pure-helper tests for the A2UI wire-protocol stand-in.
// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  applyMessage,
  getByPath,
  setByPath,
  type Surface,
  type JsonValue,
} from "@/lib/a2ui/protocol";

function emptySurface(): Surface {
  return { surfaceId: "s1", catalogId: "cat", components: [], dataModel: {} };
}

describe("protocol.applyMessage", () => {
  it("creates a surface from a createSurface message", () => {
    const s = applyMessage(emptySurface(), {
      version: "1.0",
      createSurface: {
        surfaceId: "s1",
        catalogId: "cat",
        components: [{ id: "root", component: "Text", text: "hi" }],
        dataModel: { a: 1 },
      },
    });
    expect(s.components).toHaveLength(1);
    expect(s.components[0].id).toBe("root");
    expect(s.dataModel).toEqual({ a: 1 });
  });

  it("appends components on updateComponents", () => {
    let s = applyMessage(emptySurface(), {
      version: "1.0",
      createSurface: { surfaceId: "s1", catalogId: "cat" },
    });
    s = applyMessage(s, {
      version: "1.0",
      updateComponents: {
        surfaceId: "s1",
        components: [{ id: "c1", component: "Text", text: "x" }],
      },
    });
    expect(s.components).toHaveLength(1);
    expect(s.components[0].id).toBe("c1");
  });

  it("writes nested data via updateDataModel path", () => {
    let s = applyMessage(emptySurface(), {
      version: "1.0",
      createSurface: { surfaceId: "s1", catalogId: "cat" },
    });
    s = applyMessage(s, {
      version: "1.0",
      updateDataModel: { surfaceId: "s1", path: "/invoice/total", value: 42 },
    });
    expect(getByPath(s.dataModel, "/invoice/total")).toBe(42);
  });

  it("clears a matching surface on deleteSurface and ignores other ids", () => {
    let s = applyMessage(emptySurface(), {
      version: "1.0",
      createSurface: {
        surfaceId: "s1",
        catalogId: "cat",
        components: [{ id: "root", component: "Text", text: "y" }],
      },
    });
    expect(s.components).toHaveLength(1);
    s = applyMessage(s, { version: "1.0", deleteSurface: { surfaceId: "other" } });
    expect(s.components).toHaveLength(1); // untouched
    s = applyMessage(s, { version: "1.0", deleteSurface: { surfaceId: "s1" } });
    expect(s.components).toHaveLength(0);
    expect(s.dataModel).toEqual({});
  });
});

describe("protocol.setByPath / getByPath", () => {
  it("creates intermediate objects and reads them back", () => {
    const model = setByPath({}, "/a/b/c", 7 as JsonValue);
    expect(model).toEqual({ a: { b: { c: 7 } } });
    expect(getByPath(model, "/a/b/c")).toBe(7);
  });

  it("reads a missing path as undefined", () => {
    expect(getByPath({ a: 1 }, "/a/b/c")).toBeUndefined();
  });

  it("merges into the object root on path '/'", () => {
    const model = setByPath({ a: 1 }, "/", { a: 2, b: 3 } as JsonValue);
    expect(model).toEqual({ a: 2, b: 3 });
  });
});
