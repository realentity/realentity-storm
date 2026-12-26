import { type ChatMessage } from "@realentity/storm-llm";
import { stepsOf } from "./steps-taken";

const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const result = (id: string, failed = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content: "x",
  ...(failed ? { is_error: true } : {}),
});

describe("the steps an answer took (M72-T9)", () => {
  it("each tool it used, in order, with what it named and whether it failed", () => {
    const transcript: ChatMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me look." },
          use("a", "read_step", { types: ["email.fetch", "data.save"] }),
          use("b", "read_run", { runId: "r1", stepKey: "fetch" }),
        ],
      },
      { role: "user", content: [result("a"), result("b", true)] },
      {
        role: "assistant",
        content: [use("c", "edit_part", { summary: "Read Work", part: "Replies", edits: [] }), use("d", "list_runs", {})],
      },
      { role: "user", content: [result("c"), result("d")] },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ];
    expect(stepsOf(transcript)).toEqual([
      { tool: "read_step", about: "email.fetch, data.save", failed: false },
      { tool: "read_run", about: "r1, step fetch", failed: true },
      { tool: "edit_part", about: "Replies", failed: false },
      { tool: "list_runs", about: "", failed: false },
    ]);
  });

  it("what a call names: a part made by its name, an App, an example, the parts built, else its summary, shortened", () => {
    const named = (input: unknown) => stepsOf([{ role: "assistant", content: [use("x", "tool", input)] }])[0].about;
    expect(named({ summary: "A part", kind: "pipeline", part: { name: "News", steps: [] } })).toBe("News");
    expect(named({ name: "Papers" })).toBe("Papers");
    expect(named({ id: "bills" })).toBe("bills");
    expect(named({ app: "papers" })).toBe("papers");
    expect(named({ summary: "Both", parts: [{ acronym: "papers" }, { acronym: "read_paper" }] })).toBe("papers, read_paper");
    expect(named({ summary: "The plan.", pipelines: [] })).toBe("The plan.");
    expect(named({ summary: "x".repeat(200) })).toBe(`${"x".repeat(119)}…`);
    expect(named("not an object")).toBe("");
  });

  it("none in a message without tools", () => {
    expect(stepsOf([{ role: "assistant", content: [{ type: "text", text: "Hello." }] }])).toEqual([]);
    expect(stepsOf([])).toEqual([]);
  });
});
