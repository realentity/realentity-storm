import { z } from "zod";
import { RETIRED } from "@realentity/storm-shared";
import { describeFormat } from "./formats";

// M72-T1: a format from its schema, for the builder's prompt
describe("describeFormat", () => {
  it("gives each key its type, bounds and default, ? when it may be left out, and its description", () => {
    const schema = z.object({
      name: z.string().min(1).max(40),
      limit: z.number().int().min(1).max(50).default(10).describe("how many"),
      tags: z.array(z.string()).optional(),
      on: z.literal("run.finished"),
    });
    expect(describeFormat(schema)).toBe(
      ['{', '  name: string (1–40 chars)', '  limit?: integer (1–50) = 10  # how many', '  tags?: list of string', '  on: "run.finished"', '}'].join("\n"),
    );
  });

  it("leaves out a key that is no longer written (M76-T1)", () => {
    const schema = z.object({ name: z.string(), sources: z.unknown().optional().describe(RETIRED) });
    expect(describeFormat(schema)).toBe(["{", "  name: string", "}"].join("\n"));
  });

  it("a record by what its key is; a block's description on its first line", () => {
    const schema = z.object({
      types: z.record(z.string().describe("Type"), z.object({ key: z.string() })).describe("what it keeps"),
    });
    expect(describeFormat(schema)).toBe(["{", "  types: { <Type>: {  # what it keeps", "      key: string", "    } }", "}"].join("\n"));
  });

  it("alternatives on one line when plain, one per line with keys, a union within a union spliced in", () => {
    expect(describeFormat(z.union([z.literal("manual"), z.number()]))).toBe('"manual" | number');
    const trigger = z.union([
      z.literal("manual").describe("the default"),
      z.discriminatedUnion("on", [z.object({ on: z.literal("a") }).describe("an a"), z.object({ on: z.literal("b") })]),
    ]);
    expect(describeFormat(trigger)).toBe(
      ["one of:", '  - "manual"  # the default', '  - {  # an a', '      on: "a"', "    }", "  - {", '      on: "b"', "    }"].join("\n"),
    );
  });

  it("a schema named elsewhere in the prompt by its name; a transform by what it takes", () => {
    const needs = z.record(z.string(), z.object({ kind: z.literal("text") }));
    const schema = z.object({ needs: needs.optional(), count: z.string().transform(Number) });
    expect(describeFormat(schema, { Needs: needs })).toBe(["{", "  needs?: Needs", "  count: string", "}"].join("\n"));
    // Not named again in the next call.
    expect(describeFormat(schema)).toContain('needs?: { <name>: {\n      kind: "text"');
  });

  it("a preprocessed schema by the schema it feeds (M74-T2c1: the App and pipeline formats)", () => {
    const schema = z.preprocess((v) => v, z.object({ title: z.string() }));
    expect(describeFormat(schema)).toBe(["{", "  title: string", "}"].join("\n"));
  });
});
