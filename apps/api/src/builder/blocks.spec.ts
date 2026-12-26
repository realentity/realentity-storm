import { draftTypeText, editorDraftBlock } from "./blocks";

describe("what a builder chat shows besides the user's words", () => {
  it("an editor draft ends in one newline, however many it had, and many newlines are quick", () => {
    expect(editorDraftBlock("name: Tasks")).toBe("<editor_draft>\nname: Tasks\n</editor_draft>");
    expect(editorDraftBlock("name: Tasks\n\n\n")).toBe("<editor_draft>\nname: Tasks\n</editor_draft>");
    expect(editorDraftBlock("")).toBe("<editor_draft>\n\n</editor_draft>");
    const started = Date.now();
    expect(editorDraftBlock(`a${"\n".repeat(200_000)}b`)).toHaveLength(`<editor_draft>\na${"\n".repeat(200_000)}b\n</editor_draft>`.length);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // M75-T5
  it("draft_type gives the type, then where each field is in an item, as data.mapTo's fields", () => {
    const source = "Item:\n  key: id\n  fields:\n    id: { type: text }\n";
    expect(draftTypeText({ samples: 2, source, paths: { id: "@id", due_date: "dueDate", "issuer.legal_name": "issuer.legalName" } })).toBe(
      `Drafted from 2 item(s):\n${source}\nWhere each field is in an item (data.mapTo's fields):\nfields:\n  id: "@id"\n  due_date: dueDate\n  issuer.legal_name: issuer.legalName\n`,
    );
    expect(draftTypeText({ samples: 1, source, paths: {} })).toBe(`Drafted from 1 item(s):\n${source}`);
    expect(draftTypeText({ samples: 1, source })).toBe(`Drafted from 1 item(s):\n${source}`);
  });
});
