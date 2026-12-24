// M73-T2: the coverage of every test run (unit, integration), merged and summed up per package and for Storm's
// critical parts. Each run writes Istanbul JSON to <package>/coverage/<suite>/coverage-final.json when STORM_COVERAGE is
// set (jest.cjs beside it, apps/web/vite.config.ts). A file is often measured in several runs, through its own source
// (its unit tests) and through its built code (another package's tests), whose maps differ: they are merged by line
// (a line is covered when a run covered it) and a branch by where it starts. Writes coverage/summary.md (also printed),
// coverage/files.md and coverage/summary.json.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The parts where a bug costs most, by path (a file, or a folder ending in /). */
export const CRITICAL = [
  { name: "Compiler", paths: ["packages/steps/src/compiler.ts"] },
  { name: "Policy guard", paths: ["apps/worker/src/runner/policy-guard.ts"] },
  { name: "Runner and triggers", paths: ["apps/worker/src/runner/pipeline-runner.ts", "apps/worker/src/runner/triggers.ts"] },
  { name: "Sealing (crypto)", paths: ["packages/crypto/src/"] },
  { name: "Gates (proposals)", paths: ["apps/api/src/proposals/"] },
  { name: "Resources (one way in)", paths: ["packages/db/src/resources/"] },
];

/** Every run's coverage-final.json under apps/* and packages/*. */
export function runFiles(root = ROOT) {
  const found = [];
  for (const group of ["apps", "packages"]) {
    if (!existsSync(join(root, group))) continue;
    for (const pkg of readdirSync(join(root, group))) {
      const dir = join(root, group, pkg, "coverage");
      if (!existsSync(dir)) continue;
      for (const suite of readdirSync(dir)) {
        const file = join(dir, suite, "coverage-final.json");
        if (existsSync(file)) found.push({ run: `${group}/${pkg} ${suite}`, file });
      }
    }
  }
  return found;
}

/** A path as the repository names it: relative, with "/". */
function repoPath(root, path) {
  return relative(root, path).split(sep).join("/");
}

/**
 * The runs merged: per file, its lines (line → covered) and branches (where → covered). A line is one a statement
 * starts on.
 */
export function merge(runs, root = ROOT) {
  const files = new Map();
  for (const coverage of runs) {
    for (const [abs, data] of Object.entries(coverage)) {
      const path = repoPath(root, data.path ?? abs);
      if (path.startsWith("..")) continue;
      const file = files.get(path) ?? { lines: new Map(), branches: new Map() };
      files.set(path, file);
      for (const [id, loc] of Object.entries(data.statementMap ?? {})) {
        const line = loc.start.line;
        file.lines.set(line, (file.lines.get(line) ?? false) || (data.s?.[id] ?? 0) > 0);
      }
      for (const [id, branch] of Object.entries(data.branchMap ?? {})) {
        const counts = data.b?.[id] ?? [];
        (branch.locations ?? []).forEach((loc, i) => {
          const at = `${loc.start.line}:${loc.start.column}:${i}`;
          file.branches.set(at, (file.branches.get(at) ?? false) || (counts[i] ?? 0) > 0);
        });
      }
    }
  }
  return files;
}

/** Covered and total of a file's lines and branches. */
function counts(file) {
  const covered = (m) => [...m.values()].filter(Boolean).length;
  return { lines: [covered(file.lines), file.lines.size], branches: [covered(file.branches), file.branches.size] };
}

function add(a, b) {
  return {
    lines: [a.lines[0] + b.lines[0], a.lines[1] + b.lines[1]],
    branches: [a.branches[0] + b.branches[0], a.branches[1] + b.branches[1]],
  };
}

const ZERO = { lines: [0, 0], branches: [0, 0] };

/** Sums by package, by critical part, and per file. */
export function summarize(files) {
  const packages = new Map();
  const perFile = [];
  for (const [path, file] of files) {
    const c = counts(file);
    const pkg = path.split("/").slice(0, 2).join("/");
    packages.set(pkg, add(packages.get(pkg) ?? ZERO, c));
    perFile.push({ path, ...c });
  }
  const critical = CRITICAL.map(({ name, paths }) => {
    const mine = perFile.filter((f) => paths.some((p) => (p.endsWith("/") ? f.path.startsWith(p) : f.path === p)));
    return { name, paths, files: mine.length, ...mine.reduce((sum, f) => add(sum, f), ZERO) };
  });
  return {
    packages: [...packages].map(([name, c]) => ({ name, ...c })).sort((a, b) => a.name.localeCompare(b.name)),
    critical,
    files: perFile.sort((a, b) => b.lines[1] - b.lines[0] - (a.lines[1] - a.lines[0]) || a.path.localeCompare(b.path)),
  };
}

/** "83.4% (1,204 / 1,443)", or "—" when there is nothing to count. */
export function pct([covered, total]) {
  if (total === 0) return "—";
  return `${((covered / total) * 100).toFixed(1)}% (${covered.toLocaleString("en")} / ${total.toLocaleString("en")})`;
}

export function markdown(summary, runs) {
  const total = summary.packages.reduce((sum, p) => add(sum, p), ZERO);
  return [
    "## Coverage",
    "",
    `Unit and integration tests, merged (${runs.length} runs). V8 counts a line when the code around it ran, so lines read high: branches say more.`,
    "",
    "| Package | Lines | Branches |",
    "| --- | --- | --- |",
    ...summary.packages.map((p) => `| ${p.name} | ${pct(p.lines)} | ${pct(p.branches)} |`),
    `| **All** | **${pct(total.lines)}** | **${pct(total.branches)}** |`,
    "",
    "### The critical parts",
    "",
    "| Part | Files | Lines | Branches |",
    "| --- | --- | --- | --- |",
    ...summary.critical.map((c) => `| ${c.name} | ${c.files} | ${pct(c.lines)} | ${pct(c.branches)} |`),
    "",
  ].join("\n");
}

export function filesMarkdown(summary) {
  return [
    "## Coverage per file, most lines not covered first",
    "",
    "| File | Lines not covered | Lines | Branches |",
    "| --- | --- | --- | --- |",
    ...summary.files.map((f) => `| ${f.path} | ${f.lines[1] - f.lines[0]} | ${pct(f.lines)} | ${pct(f.branches)} |`),
    "",
  ].join("\n");
}

function main() {
  const runs = runFiles();
  if (runs.length === 0) {
    console.error("No coverage found: run the tests with STORM_COVERAGE=1 first (pnpm test, pnpm test:e2e).");
    process.exit(1);
  }
  const summary = summarize(merge(runs.map((r) => JSON.parse(readFileSync(r.file, "utf8")))));
  const out = join(ROOT, "coverage");
  mkdirSync(out, { recursive: true });
  const md = markdown(summary, runs);
  writeFileSync(join(out, "summary.md"), md);
  writeFileSync(join(out, "files.md"), filesMarkdown(summary));
  writeFileSync(join(out, "summary.json"), JSON.stringify({ runs: runs.map((r) => r.run), ...summary }, null, 2));
  console.log(md);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
