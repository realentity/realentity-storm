import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CRITICAL, filesMarkdown, markdown, merge, pct, runFiles, summarize } from "./coverage.mjs";

const ROOT = join(tmpdir(), "storm-coverage-root");
const at = (line, column = 0) => ({ start: { line, column }, end: { line, column: column + 5 } });

/** One run's Istanbul JSON for a file: statements on `lines` (line → hits), branches as [line, column, hits]. */
function run(path, lines, branches = []) {
  const abs = join(ROOT, path);
  return {
    [abs]: {
      path: abs,
      statementMap: Object.fromEntries(Object.keys(lines).map((line, i) => [i, at(Number(line))])),
      s: Object.fromEntries(Object.values(lines).map((hits, i) => [i, hits])),
      branchMap: { 0: { locations: branches.map(([line, column]) => at(line, column)) } },
      b: { 0: branches.map(([, , hits]) => hits) },
    },
  };
}

// M73-T2: a file measured in several runs, through its own source and through its built code.
test("merges the runs by line and a branch by where it starts: covered when any run covered it", () => {
  const unit = run("packages/steps/src/compiler.ts", { 1: 1, 2: 0, 3: 0 }, [
    [2, 4, 0],
    [3, 0, 2],
  ]);
  const e2e = run("packages/steps/src/compiler.ts", { 2: 5, 3: 0, 4: 0 }, [
    [2, 4, 1],
    [5, 0, 0],
  ]);
  const file = merge([unit, e2e], ROOT).get("packages/steps/src/compiler.ts");
  assert.deepEqual([...file.lines].sort(), [
    [1, true],
    [2, true],
    [3, false],
    [4, false],
  ]);
  assert.deepEqual([...file.branches.values()].filter(Boolean).length, 2);
  assert.equal(file.branches.size, 3);
});

test("leaves out files outside the repository", () => {
  const outside = { "/elsewhere/x.ts": { path: join(ROOT, "..", "elsewhere", "x.ts"), statementMap: { 0: at(1) }, s: { 0: 1 } } };
  assert.equal(merge([outside], ROOT).size, 0);
});

test("sums by package and by critical part; files with the most lines not covered first", () => {
  const files = merge(
    [
      run("packages/steps/src/compiler.ts", { 1: 1, 2: 1, 3: 0, 4: 1 }, [
        [1, 0, 1],
        [2, 0, 0],
      ]),
      run("packages/steps/src/describe.ts", { 1: 0, 2: 0, 3: 0 }),
      run("packages/crypto/src/envelope.ts", { 1: 1 }),
      run("apps/api/src/proposals/proposals.service.ts", { 1: 0, 2: 1 }),
    ],
    ROOT,
  );
  const summary = summarize(files);
  assert.deepEqual(
    summary.packages.map((p) => [p.name, p.lines, p.branches]),
    [
      ["apps/api", [1, 2], [0, 0]],
      ["packages/crypto", [1, 1], [0, 0]],
      ["packages/steps", [3, 7], [1, 2]],
    ],
  );
  const byName = Object.fromEntries(summary.critical.map((c) => [c.name, c]));
  assert.deepEqual([byName.Compiler.files, byName.Compiler.lines, byName.Compiler.branches], [1, [3, 4], [1, 2]]);
  assert.deepEqual([byName["Sealing (crypto)"].files, byName["Sealing (crypto)"].lines], [1, [1, 1]]);
  assert.deepEqual([byName["Gates (proposals)"].files, byName["Gates (proposals)"].lines], [1, [1, 2]]);
  assert.deepEqual([byName["Policy guard"].files, byName["Policy guard"].lines], [0, [0, 0]]);
  assert.equal(summary.critical.length, CRITICAL.length);
  assert.deepEqual(
    summary.files.map((f) => f.path),
    [
      "packages/steps/src/describe.ts",
      "apps/api/src/proposals/proposals.service.ts",
      "packages/steps/src/compiler.ts",
      "packages/crypto/src/envelope.ts",
    ],
  );
});

test("writes a percentage with its counts, and a dash when there is nothing to count", () => {
  assert.equal(pct([1204, 1443]), "83.4% (1,204 / 1,443)");
  assert.equal(pct([0, 0]), "—");
  const summary = summarize(merge([run("packages/steps/src/compiler.ts", { 1: 1, 2: 0 })], ROOT));
  const md = markdown(summary, [{}, {}]);
  assert.match(md, /merged \(2 runs\)/);
  assert.match(md, /\| packages\/steps \| 50\.0% \(1 \/ 2\) \| — \|/);
  assert.match(md, /\| \*\*All\*\* \| \*\*50\.0% \(1 \/ 2\)\*\* \|/);
  assert.match(md, /\| Compiler \| 1 \| 50\.0% \(1 \/ 2\) \| — \|/);
  assert.match(filesMarkdown(summary), /\| packages\/steps\/src\/compiler\.ts \| 1 \| 50\.0% \(1 \/ 2\) \| — \|/);
});

test("finds every run's coverage under apps and packages", () => {
  const root = mkdtempSync(join(tmpdir(), "storm-coverage-"));
  try {
    for (const dir of [
      "apps/api/coverage/unit",
      "apps/api/coverage/e2e",
      "packages/steps/coverage/unit",
      "packages/steps/coverage/other",
    ]) {
      mkdirSync(join(root, dir), { recursive: true });
      if (!dir.endsWith("other")) writeFileSync(join(root, dir, "coverage-final.json"), "{}");
    }
    mkdirSync(join(root, "packages/crypto"), { recursive: true });
    assert.deepEqual(
      runFiles(root)
        .map((r) => r.run)
        .sort(),
      ["apps/api e2e", "apps/api unit", "packages/steps unit"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
