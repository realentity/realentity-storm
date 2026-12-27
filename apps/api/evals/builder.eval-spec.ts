import { createPrismaConnection } from "@realentity/storm-db";
import { ClaudeChat, OpenAiApi, OpenAiChat, type LlmChat } from "@realentity/storm-llm";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXAMPLE_LOOKUPS } from "../src/builder/builder.service";
import { ExampleLookups } from "../src/builder/example-lookups";
import { createTestApp } from "../test/support/test-app";
import { loadCases, matrix, type Case } from "./builder.eval";
import { runCase, type CaseRun } from "./builder-run";

/** What `pnpm eval:builder` was asked (builder.eval.ts passes its flags on as STORM_EVAL). */
interface EvalOptions {
  only?: string[];
  runs?: number;
  maxTurns?: number;
  model?: string;
  baseUrl?: string;
}

/** M70-T3: the examples the builder may look up: not the one the case rebuilds (the eval measures building, not copying). */
class CaseExamples {
  current = new ExampleLookups();
  list = () => this.current.list();
  read = (id: string) => this.current.read(id);
  hide(c: Case) {
    this.current = new ExampleLookups(c.file?.startsWith("apps/") ? [c.file.replace(/^apps\/|\.yaml$/g, "")] : []);
  }
}

// M7-V1, M67-V1, M72-T10: the builder's eval with a real model, on the engine as a chat runs it (builder-run.ts): each
// case's workspace set up through a test api, what the user says sent to its chat, the answers judged. Run by hand
// (pnpm eval:builder), never in CI: it costs money. Writes evals/results/<date>-builder.json.
it("the builder's eval cases, with a real model", async () => {
  const options = JSON.parse(process.env.STORM_EVAL ?? "{}") as EvalOptions;
  const runs = options.runs ?? 1;
  const cases = loadCases().filter((c) => !options.only || options.only.some((o) => c.name.toLowerCase().includes(o) || c.file?.includes(o)));
  // The builder's model: Claude (its default for the builder, or --model), or a model on an OpenAI-compatible server
  // (--base-url http://localhost:11434/v1 --model qwen3:14b: Ollama, M60), which costs nothing.
  let llm: LlmChat;
  if (options.baseUrl) {
    if (!options.model) throw new Error("--base-url needs --model (the model's name on that server)");
    llm = new OpenAiChat(new OpenAiApi({ baseUrl: options.baseUrl, apiKey: process.env.LLM_OPENAI_API_KEY }));
  } else {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set in .env");
    llm = ClaudeChat.fromApiKey(apiKey);
  }
  const examples = new CaseExamples();
  const api = await createTestApp({ builderLlm: llm, overrides: [{ provide: EXAMPLE_LOOKUPS, useValue: examples }] });
  const db = createPrismaConnection();
  try {
    const agent = await api.signedIn();
    const model = options.baseUrl ? `openai:${options.model}` : options.model;
    if (model) {
      const user = await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } });
      await db.client.modelSetting.upsert({
        where: { userId_taskKey: { userId: user.userId, taskKey: "builder" } },
        create: { userId: user.userId, taskKey: "builder", model },
        update: { model },
      });
    }

    const results: (CaseRun & { run: number; pass: boolean })[] = [];
    for (const c of cases) {
      for (let run = 1; run <= runs; run++) {
        examples.hide(c);
        const result = await runCase(c, agent, options.maxTurns ?? 4);
        const pass = result.problems.length === 0;
        console.log(`${pass ? "PASS" : "FAIL"} ${c.name}${runs > 1 ? ` [${run}/${runs}]` : ""} (${result.turns.length} turn(s), $${result.costUsd.toFixed(2)})${pass ? "" : `\n  ${result.problems.join("\n  ")}`}`);
        results.push({ ...result, run, pass });
        // Each case starts from nothing of the user's.
        await db.client.builderChat.deleteMany();
        await db.client.appDraft.deleteMany();
        await db.client.pipeline.deleteMany();
        await db.client.app.deleteMany();
      }
    }

    // M67's exit: a case passes in at least 2 of 3 runs (all runs, with fewer than 3).
    const byCase = cases.map((c) => {
      const mine = results.filter((r) => r.name === c.name);
      const passed = mine.filter((r) => r.pass).length;
      return { name: c.name, passed, runs: mine.length, pass: runs >= 3 ? passed * 3 >= runs * 2 : passed === mine.length };
    });
    const passing = byCase.filter((c) => c.pass).length;
    const costUsd = results.reduce((sum, r) => sum + r.costUsd, 0);
    const { covered, gaps } = matrix(loadCases());
    const chosen = model ?? "the builder's default";
    console.log(`\n${passing}/${byCase.length} cases pass · ${chosen} · $${costUsd.toFixed(2)}`);
    console.log(`Capabilities no case uses (${gaps.length}): ${gaps.join(", ") || "none"}`);
    const dir = resolve(__dirname, "results");
    mkdirSync(dir, { recursive: true });
    const file = resolve(dir, `${new Date().toISOString().slice(0, 16).replace(":", "")}-builder.json`);
    writeFileSync(file, `${JSON.stringify({ model: chosen, runs, passing, total: byCase.length, costUsd, cases: byCase, gaps, covered, results }, null, 2)}\n`);
    console.log(`Results: ${file}`);
    expect(byCase.filter((c) => !c.pass).map((c) => c.name)).toEqual([]);
  } finally {
    await db.close();
    await api.close();
  }
});
