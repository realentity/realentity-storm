import assert from "node:assert/strict";
import { test } from "node:test";
import { mutants, report } from "./mutate.mjs";

test("one mutant per change at each place, on code lines only", () => {
  const source = [
    'import { a } from "./a";',
    "// if (a === b) a comment",
    "/**",
    " * x === y in a doc comment",
    " */",
    "export function f(a: number, b: number): boolean {",
    "  if (a === b && !done) return true;",
    '  const message = "a === b, said";',
    "  return a < b; // a > b",
    "}",
  ].join("\n");
  assert.deepEqual(
    mutants(source).map((m) => `${m.line}: ${m.mutated}`),
    [
      "7: if (a !== b && !done) return true;",
      "7: if (a === b || !done) return true;",
      "7: if (a === b && !done) return false;",
      "7: if (a === b && done) return true;",
      "9: return a <= b; // a > b",
    ],
  );
});

test("a mutant changes only its line, keeping the source's line endings", () => {
  const source = "const a = 1;\r\nif (a > 0) go();\r\nend();";
  const [mutant] = mutants(source);
  assert.equal(mutant.apply(source), "const a = 1;\r\nif (a >= 0) go();\r\nend();");
});

test("the report counts both passes and lists what survived both, its pipes kept in their cells", () => {
  const results = {
    a: { line: 3, original: "a || b", mutated: "a && b", pass1: "survived", pass2: "survived" },
    b: { line: 1, original: "x === y", mutated: "x !== y", pass1: "killed" },
    c: { line: 2, original: "p < q", mutated: "p <= q", pass1: "survived", pass2: "killed" },
  };
  const text = report("src/x.ts", results);
  assert.match(text, /Pass 1: 3 run, 1 killed, 2 survived\./);
  assert.match(text, /Pass 2: 2 run, 1 killed, 1 survived\./);
  assert.match(text, /\| 3 \| `a \\\|\\\| b` \| `a && b` \| survived \|/);
  assert.doesNotMatch(text, /p <= q/);
});

test("TypeScript's ! after a name isn't a negation: no mutant; nor a ?? (the same as || where Storm uses it)", () => {
  const source = "const moves = type.stages!.moves ?? [];\nif (!ready) wait(uses![name]);";
  assert.deepEqual(
    mutants(source).map((m) => m.mutated),
    ["if (ready) wait(uses![name]);"],
  );
});
