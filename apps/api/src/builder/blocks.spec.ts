import { editorDraftBlock } from "./blocks";

describe("what a builder chat shows besides the user's words", () => {
  it("an editor draft ends in one newline, however many it had, and many newlines are quick", () => {
    expect(editorDraftBlock("name: Tasks")).toBe("<editor_draft>\nname: Tasks\n</editor_draft>");
    expect(editorDraftBlock("name: Tasks\n\n\n")).toBe("<editor_draft>\nname: Tasks\n</editor_draft>");
    expect(editorDraftBlock("")).toBe("<editor_draft>\n\n</editor_draft>");
    const started = Date.now();
    expect(editorDraftBlock(`a${"\n".repeat(200_000)}b`)).toHaveLength(`<editor_draft>\na${"\n".repeat(200_000)}b\n</editor_draft>`.length);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
