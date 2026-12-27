import { type DataFieldView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { fieldKind, fieldMarks } from "./data-fields";

const field = (f: Partial<DataFieldView>): DataFieldView => ({ name: "x", kind: "text", required: false, mine: false, encrypted: false, ...f });

// M68-T2: a field on the Data page, said shortly
describe("a field's kind and marks", () => {
  it("says a ref's type and a list's kind", () => {
    expect(fieldKind(field({ kind: "money" }))).toBe("money");
    expect(fieldKind(field({ kind: "ref", to: "bill" }))).toBe("ref to bill");
    expect(fieldKind(field({ kind: "list", of: "ref", to: "path" }))).toBe("list of path");
    expect(fieldKind(field({ kind: "list", of: "text" }))).toBe("list of text");
  });

  it("marks it required, mine, encrypted, in that order; none: no marks", () => {
    expect(fieldMarks(field({ required: true, mine: true, encrypted: true }))).toEqual(["required", "mine", "encrypted"]);
    expect(fieldMarks(field({ mine: true }))).toEqual(["mine"]);
    expect(fieldMarks(field({}))).toEqual([]);
  });
});
