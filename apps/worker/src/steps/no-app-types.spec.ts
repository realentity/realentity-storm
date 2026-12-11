import { exampleApps } from "@realentity/storm-shared/example-files";
import { readAppSource } from "@realentity/storm-shared";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// M71-T6: no step executor knows an App's type: none names one as a string ("job", "bill") to read, write or move
describe("the worker's steps name no App type", () => {
  const types = new Set(exampleApps().flatMap((source) => Object.keys(readAppSource(source).types)));
  const sources = readdirSync(__dirname)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".spec.ts"))
    .map((file) => ({ file, text: readFileSync(join(__dirname, file), "utf8") }));

  it("reads every step file", () => {
    expect(sources.map((s) => s.file)).toEqual(expect.arrayContaining(["entity-steps.ts", "llm-steps.ts", "form-steps.ts"]));
  });

  it("finds none of the examples' type names as a string literal", () => {
    // A step's own vocabulary, not an App's (M74-T4b2: a type's name is snake_case, as these words are): where an
    // agent's or a form's answer came from, a link's role, a passage's path, a memory's quote; a product page's
    // schema.org "@type": "Product".
    const source: Record<string, string[]> = {
      "product-step.ts": ["Product"],
      "agent-steps.ts": ["profile", "link"],
      "form-steps.ts": ["profile"],
      "teach-step.ts": ["link", "role"],
      "topic-context.ts": ["path"],
      "topic-source-steps.ts": ["path"],
      "topic-memory-steps.ts": ["quote"],
    };
    const named = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/["'`]([A-Za-z][A-Za-z0-9_]*)["'`]/g)]
        .filter(([, name]) => types.has(name) && !source[file]?.includes(name))
        .map(([, name]) => `${file}: "${name}"`),
    );
    expect(named).toEqual([]);
  });
});
