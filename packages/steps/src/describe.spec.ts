import { defaultCatalog, StepCatalog } from "./catalog";
import { describeCatalog, describeIndex, describeSteps } from "./describe";

// M72-T1: the index in the builder's prompt, the steps whole on demand
describe("describeIndex and describeSteps", () => {
  const catalog = defaultCatalog();

  it("the index: one line per step, its first clause, its parameters' names, side effects marked", () => {
    const lines = describeIndex(catalog).split("\n");
    expect(lines).toHaveLength(catalog.list().length);
    expect(lines).toContain("- data.filter: Keeps items matching every condition (items, where)");
    // Not cut inside brackets: "(an acronym, e.g. prices; …)" stays whole.
    expect(lines.find((l) => l.startsWith("- data.history:"))).toContain("(an acronym, e.g. prices; the first run that records makes it) by `key`, and adds");
    expect(lines.find((l) => l.startsWith("- email.send"))).toMatch(/^- email\.send \[side effect\]: .* \(to, subject, body, inReplyTo\?/);
    expect(lines.every((l) => l.length < 400)).toBe(true);
  });

  it("a first clause longer than 200 characters ends where it could, never inside a word or a bracket", () => {
    const cut = describeIndex(catalog)
      .split("\n")
      .filter((l) => l.includes("…"));
    expect(cut.length).toBeGreaterThan(0);
    for (const line of cut) {
      const clause = line.slice(line.indexOf(": ") + 2, line.indexOf("…"));
      expect(clause.length).toBeLessThanOrEqual(200);
      expect(clause).toMatch(/[)\w]$/);
      expect(clause.split("(").length).toBe(clause.split(")").length);
    }
    expect(cut.find((l) => l.startsWith("- file.keep:"))).toContain("(`telegram`: {{trigger.file}}; null keeps nothing)… (type,");
  });

  it("cuts a long clause at its last comma outside brackets, else at its last word", () => {
    const filter = catalog.get("data.filter")!;
    const line = (description: string) => describeIndex(new StepCatalog([{ ...filter, description }]));
    const words = "some words ".repeat(14);
    expect(line(`Reads (a, b) ${words}from here, and ${words}more.`)).toBe(`- data.filter: Reads (a, b) ${words}from here… (items, where)`);
    // A bracket closed inside another is no place to end.
    expect(line(`Reads (a (b) ${words}${words}) more.`)).toMatch(/^- data\.filter: Reads \(a \(b\) (some words ?)+… \(items, where\)$/);
    expect(line(`Reads ${words}${words}`)).toMatch(/^- data\.filter: Reads (some words ){17}some… \(items, where\)$/);
  });

  it("the steps named whole, in the order asked, each once; the ones it doesn't have said apart", () => {
    const { text, unknown } = describeSteps(catalog, ["data.save", "nope.step", "data.filter", "data.save"]);
    expect([...text.matchAll(/^## (\S+)$/gm)].map((m) => m[1])).toEqual(["data.save", "data.filter"]);
    expect(unknown).toEqual(["nope.step"]);
    expect(describeSteps(catalog, ["nope.step"])).toEqual({ text: "", unknown: ["nope.step"] });
  });
});

describe("describeCatalog", () => {
  const text = describeCatalog(defaultCatalog());

  it("lists every catalog step, and only those", () => {
    const listed = [...text.matchAll(/^## (\S+)$/gm)].map((m) => m[1]);
    expect(listed).toEqual(
      defaultCatalog()
        .list()
        .map((s) => s.type),
    );
  });

  it("gives each parameter's type, bounds, default and whether it may be left out", () => {
    expect(text).toContain("## email.fetch");
    expect(text).toContain('  mailbox?: string (1–200 chars) = "INBOX"');
    expect(text).toContain("  limit?: integer (1–200) = 50");
    expect(text).toContain('  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "in" | "nin"');
    expect(text).toContain("  to: string (email)");
    expect(text).toContain("  messages: list of EmailMessage");
    expect(text).toMatch(/^EmailMessage:\n {2}uid: integer$/m);
    expect(text).not.toContain("9007199254740991");
  });

  it("flags side effects and their targets, and LLM-written output", () => {
    expect(text).toMatch(/## email\.send\n.*\nFlags: SIDE EFFECT .*; targets: to \(recipient\)/);
    expect(text).toMatch(/## email\.draftReply\n.*\nFlags: output written by an LLM/);
  });
});
