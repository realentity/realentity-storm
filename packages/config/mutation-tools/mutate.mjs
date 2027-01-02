// M73-T4: mutation testing of Storm's critical parts, our own (no Stryker): each mutant is one small change to one line
// of the part's source (=== for !==, < for <=, && for ||, a ! dropped, ...). Pass 1 runs the part's own tests on each;
// a mutant they don't fail on survives. Pass 2 runs the survivors against wider tests (the integration tests, the
// package built first when they use its built code). What survives both is a test missing, or a change that means the
// same (equivalent): read each one. Results go to coverage/mutation/<part>.json as they come, so a run stopped goes on
// where it was; coverage/mutation/<part>.md lists the survivors.
//
//   pnpm mutation <part> [--pass 1|2] [--lines 120-180] [--again] [--fresh]
//
// --again: pass 1 once more on its survivors only (after tests were added for them); --fresh: everything again.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const STEPS_UNIT = "pnpm --filter @realentity/storm-steps exec jest --bail --silent";
const STEPS_BUILD = "pnpm --filter @realentity/storm-steps build";
const SHARED_BUILD = "pnpm --filter @realentity/storm-shared build";
const WORKER_E2E = (...specs) =>
  `pnpm --filter @realentity/storm-worker exec jest --config ./test/jest-e2e.config.js --runInBand --bail --silent ${specs.map((s) => `test/${s}.e2e-spec.ts`).join(" ")}`;
/** M81: the api's unit tests named. */
const API_UNIT = (...specs) => `pnpm --filter @realentity/storm-api exec jest --bail --silent ${specs.join(" ")}`;
const API_E2E = (...specs) =>
  `pnpm --filter @realentity/storm-api exec jest --config ./test/jest-e2e.config.js --runInBand --bail --silent ${specs.map((s) => `test/${s}.e2e-spec.ts`).join(" ")}`;

/** The parts, each with its tests: pass 1 (its own, quick) and pass 2 (wider; Docker for the integration tests). */
export const PARTS = {
  compiler: {
    file: "packages/steps/src/compiler.ts",
    pass1: [STEPS_UNIT],
    pass2: [
      STEPS_BUILD,
      WORKER_E2E("runner", "examples-dry-run", "approved-targets", "gate-after-change", "inputs", "triggers"),
      API_E2E("pipelines", "builder-check", "every-pipeline-in-app"),
    ],
    // After pass 2, the built code is the source's again.
    after: STEPS_BUILD,
  },
  // M84-T2 (G11): http.fetch's answerStatuses, the schema and the worker's read (mutated by --lines, the new ones).
  catalog: {
    file: "packages/steps/src/catalog.ts",
    pass1: [STEPS_UNIT],
    pass2: [STEPS_BUILD, WORKER_E2E("read-failures")],
    after: STEPS_BUILD,
  },
  "http-fetch": {
    file: "apps/worker/src/steps/http-steps.ts",
    pass1: [WORKER_E2E("read-failures")],
    pass2: [WORKER_E2E("api-keys", "newsletter", "releases")],
  },
  "policy-guard": {
    file: "apps/worker/src/runner/policy-guard.ts",
    pass1: ["pnpm --filter @realentity/storm-worker exec jest --bail --silent src/runner/policy-guard.spec.ts"],
    pass2: [WORKER_E2E("approved-targets", "gate-after-change", "halfway", "runner", "read-failures", "agent")],
  },
  // M81-T7: the public API's guard, its token gate, and its grant checks.
  "access-rule": {
    file: "packages/shared/src/access-api.ts",
    pass1: ["pnpm --filter @realentity/storm-shared exec jest --bail --silent src/access-api.spec.ts"],
    pass2: [SHARED_BUILD, API_E2E("public-data", "mcp", "public-runs", "access-tokens")],
    after: SHARED_BUILD,
  },
  "access-guard": {
    file: "apps/api/src/auth/access.guard.ts",
    pass1: [API_E2E("access-routes", "access-tokens")],
    pass2: [API_E2E("auth", "mcp")],
  },
  "token-gate": {
    file: "apps/api/src/auth/token-gate.service.ts",
    pass1: [API_UNIT("src/auth/access-limiter.spec.ts"), API_E2E("access-tokens", "access-routes")],
    pass2: [API_E2E("mcp", "public-data", "auth")],
  },
  "access-limiter": {
    file: "apps/api/src/auth/access-limiter.ts",
    pass1: [API_UNIT("src/auth/access-limiter.spec.ts")],
    pass2: [API_E2E("access-tokens")],
  },
  mcp: {
    file: "apps/api/src/access/mcp.service.ts",
    pass1: [API_UNIT("src/access/mcp.service.spec.ts"), API_E2E("mcp")],
    pass2: [API_E2E("public-fuzz", "access-tokens")],
  },
  "access-grants": {
    file: "apps/api/src/access/access-grants.ts",
    pass1: [API_E2E("public-data", "public-runs")],
    pass2: [API_E2E("mcp", "public-fuzz")],
  },
  // M82-T5: the Design right and its tools.
  design: {
    file: "apps/api/src/access/design.service.ts",
    pass1: [API_UNIT("src/access/design.service.spec.ts")],
    pass2: [API_E2E("design")],
  },
  "public-data": {
    file: "apps/api/src/access/public-data.service.ts",
    pass1: [API_UNIT("src/access/public-data.service.spec.ts"), API_E2E("public-data")],
    pass2: [API_E2E("mcp", "public-fuzz")],
  },
};

/**
 * The changes a mutant makes: what it finds on a line, and what it puts instead. Not `??` for `||`: on an object, a list
 * or a part of a split text (Storm's uses of it) they are the same, so each would survive and say nothing.
 */
export const OPERATORS = [
  [" === ", " !== "],
  [" !== ", " === "],
  [" < ", " <= "],
  [" <= ", " < "],
  [" > ", " >= "],
  [" >= ", " > "],
  [" && ", " || "],
  [" || ", " && "],
  [".some(", ".every("],
  [".every(", ".some("],
  [/\btrue\b/, "false"],
  [/\bfalse\b/, "true"],
  // A negation dropped; not TypeScript's ! after a name (x!.y), which nothing runs.
  [/(?<![\w)\]])!(?=[\w(])/, ""],
  [" + 1", " - 1"],
  [" - 1", " + 1"],
];

/** Whether position `at` of a line is inside a string or a template's text (an odd number of its quotes before it). */
function inText(line, at) {
  const before = line.slice(0, at);
  return ['"', "'", "`"].some((quote) => (before.split(quote).length - 1) % 2 === 1);
}

/** The lines no mutant touches: comments, imports, types and interfaces, blank ones. */
function skipped(line, inComment) {
  const text = line.trim();
  return (
    inComment ||
    text === "" ||
    text.startsWith("//") ||
    text.startsWith("*") ||
    text.startsWith("/*") ||
    text.startsWith("import ") ||
    text.startsWith("export type ") ||
    text.startsWith("type ") ||
    text.startsWith("export interface ") ||
    text.startsWith("interface ")
  );
}

/** Every mutant of a source: one change at one place of one line, with an id stable while the line is unchanged. */
export function mutants(source) {
  const lines = source.split(/\r?\n/);
  const found = [];
  let inComment = false;
  lines.forEach((line, index) => {
    const opens = line.trim().startsWith("/*");
    if (opens) inComment = true;
    if (!skipped(line, inComment)) {
      // A comment at the end of a line isn't code.
      const code = line.replace(/\s\/\/.*$/, "");
      for (const [find, replace] of OPERATORS) {
        const pattern =
          typeof find === "string" ? new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : new RegExp(find.source, "g");
        for (const match of code.matchAll(pattern)) {
          if (inText(code, match.index)) continue;
          const mutated = line.slice(0, match.index) + replace + line.slice(match.index + match[0].length);
          found.push({
            id: `${index + 1}:${match.index}:${String(find)}`,
            line: index + 1,
            original: line.trim(),
            mutated: mutated.trim(),
            apply: (all) => withLine(all, index, mutated),
          });
        }
      }
    }
    if (line.includes("*/")) inComment = false;
  });
  return found;
}

function withLine(source, index, mutated) {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  lines[index] = mutated;
  return lines.join(newline);
}

/** Runs the commands in turn: whether all passed, and whether one ran out of time (a mutant that hangs is caught). */
function passes(commands, timeoutMs) {
  for (const command of commands) {
    const run = spawnSync(command, { cwd: ROOT, shell: true, stdio: "ignore", timeout: timeoutMs });
    if (run.error?.code === "ETIMEDOUT") return { passed: false, why: "timeout" };
    if (run.status !== 0) return { passed: false, why: "failed" };
  }
  return { passed: true };
}

function parseArgs(argv) {
  const [part, ...rest] = argv;
  const option = (name) => {
    const at = rest.indexOf(`--${name}`);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const lines = option("lines")?.split("-").map(Number);
  return { part, pass: Number(option("pass") ?? 1), lines, fresh: rest.includes("--fresh"), again: rest.includes("--again") };
}

function main() {
  const { part, pass, lines, fresh, again } = parseArgs(process.argv.slice(2));
  const config = PARTS[part];
  if (!config) {
    console.error(`Which part? ${Object.keys(PARTS).join(", ")}`);
    process.exit(2);
  }
  const file = join(ROOT, config.file);
  const out = join(ROOT, "coverage", "mutation");
  mkdirSync(out, { recursive: true });
  // The source as it was, kept until it is back: a run that ended without putting it back (killed, or the file held
  // by another program) leaves it, and the next run refuses to start on a mutant.
  const kept = join(out, `${part}.original`);
  if (existsSync(kept)) {
    console.error(`A run of ${part} ended with ${config.file} perhaps still mutated: compare it with ${kept}, put it back, then delete that file.`);
    process.exit(1);
  }
  const original = readFileSync(file, "utf8");
  writeFileSync(kept, original);
  const resultsFile = join(out, `${part}.json`);
  const results = !fresh && existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, "utf8")) : {};
  const restore = () => {
    // Windows refuses a write now and then while an editor or a watcher reads the file: tried again, then checked.
    for (let tries = 1; ; tries++) {
      try {
        writeFileSync(file, original);
        if (readFileSync(file, "utf8") === original) break;
      } catch (error) {
        if (tries >= 20) throw error;
      }
      if (tries >= 20) throw new Error(`${config.file} isn't back as it was: put it back from ${kept}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    rmSync(kept);
  };
  process.on("SIGINT", () => {
    restore();
    process.exit(130);
  });

  const commands = pass === 1 ? config.pass1 : config.pass2;
  const timeoutMs = pass === 1 ? 5 * 60_000 : 20 * 60_000;
  // The tests pass on the source as it is, or nothing they say about a mutant counts.
  if (!passes(commands, timeoutMs).passed) {
    console.error(`The tests of pass ${pass} fail on ${config.file} unchanged: fix them first.`);
    rmSync(kept);
    process.exit(1);
  }

  const all = mutants(original).filter((m) => !lines || (m.line >= lines[0] && m.line <= lines[1]));
  // Pass 1: each mutant not done yet (--again: those that survived it). Pass 2: those that survived pass 1, not run in it.
  const todo = all.filter((m) =>
    pass === 2 ? results[m.id]?.pass1 === "survived" && !results[m.id].pass2 : again ? results[m.id]?.pass1 === "survived" : !results[m.id],
  );
  console.log(`${config.file}: ${all.length} mutants, ${todo.length} to run in pass ${pass}`);
  try {
    for (const [i, mutant] of todo.entries()) {
      writeFileSync(file, mutant.apply(original));
      const { passed, why } = passes(commands, timeoutMs);
      const outcome = passed ? "survived" : why === "timeout" ? "timeout" : "killed";
      // Run again in pass 1 and surviving still, what pass 2 said of it still holds: the wider tests didn't change.
      results[mutant.id] = {
        ...results[mutant.id],
        line: mutant.line,
        original: mutant.original,
        mutated: mutant.mutated,
        [`pass${pass}`]: outcome,
      };
      writeFileSync(resultsFile, JSON.stringify(results, null, 1));
      console.log(`${i + 1}/${todo.length} ${outcome.padEnd(8)} ${mutant.line}: ${mutant.mutated}`);
    }
  } finally {
    restore();
    if (pass === 2 && config.after) passes([config.after], timeoutMs);
  }
  // Only the mutants the source has now: a line changed since, or an operator dropped, leaves results of none.
  const ids = new Set(mutants(original).map((m) => m.id));
  const current = Object.fromEntries(Object.entries(results).filter(([id]) => ids.has(id)));
  writeFileSync(join(out, `${part}.md`), report(config.file, current));
  console.log(report(config.file, current));
}

/** Code in a table's cell: its pipes kept from ending the cell. */
const cell = (code) => `\`${code.replace(/\|/g, "\\|")}\``;

/** The counts and the survivors of both passes, by line. */
export function report(file, results) {
  const entries = Object.values(results);
  const count = (pass, outcome) => entries.filter((r) => r[pass] === outcome).length;
  const survivors = entries
    .filter((r) => r.pass1 === "survived" && r.pass2 !== "killed" && r.pass2 !== "timeout")
    .sort((a, b) => a.line - b.line);
  return [
    `# Mutants of ${file}`,
    "",
    `Pass 1: ${entries.length} run, ${count("pass1", "killed") + count("pass1", "timeout")} killed, ${count("pass1", "survived")} survived.`,
    `Pass 2: ${entries.filter((r) => r.pass2).length} run, ${count("pass2", "killed") + count("pass2", "timeout")} killed, ${count("pass2", "survived")} survived.`,
    "",
    ...(survivors.length === 0
      ? ["No survivors."]
      : [
          "| Line | Was | Mutant | Pass 2 |",
          "|---|---|---|---|",
          ...survivors.map((r) => `| ${r.line} | ${cell(r.original)} | ${cell(r.mutated)} | ${r.pass2 ?? "not run"} |`),
        ]),
    "",
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
