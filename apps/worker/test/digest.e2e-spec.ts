import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { TestEnvironment } from "@realentity/storm-testing";
import { NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { DigestStep } from "../src/steps/digest-step";
import { createVersion } from "./support/test-steps";

/** M74-T2d: the pipeline of this version put in an App of this title: said with the App's title. */
async function inApp(db: PrismaConnection, userId: string, pipelineVersionId: string, title: string, acronym: string): Promise<void> {
  const { appId } = await db.client.app.create({ data: { userId, name: title, acronym } });
  const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId } });
  await db.client.pipeline.update({ where: { pipelineId }, data: { appId } });
}

const SIMPLE = (name: string) => `
title: ${name}
steps:
  - id: tell
    type: notify.telegram
    with: { text: hi }
`;

// M4-T7
describe("notify.digest", () => {
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  it("tells what ran, what waits for the user, what failed and what the LLM cost, and sends it", async () => {
    const replies = await createVersion(db.client, userId, SIMPLE("Recruiter replies"));
    const digest = await createVersion(db.client, userId, SIMPLE("Digest"));
    await inApp(db, userId, replies, "Mail", "mail");
    const now = new Date();
    const run = (pipelineVersionId: string, status: "DONE" | "FAILED" | "WAITING_FOR_USER", hoursAgo: number, summary?: string) =>
      db.client.run.create({
        data: {
          userId,
          pipelineVersionId,
          trigger: "schedule",
          status,
          summary,
          startedAt: new Date(now.getTime() - hoursAgo * 3_600_000),
        },
      });

    const done = await run(replies, "DONE", 2);
    await db.client.step.create({
      data: {
        runId: done.runId,
        stepKey: "draft",
        type: "email.draftReply",
        status: "DONE",
        startedAt: new Date(now.getTime() - 2 * 3_600_000),
        llmUsage: { costUsd: 0.0123 },
      },
    });
    const failed = await run(replies, "FAILED", 3);
    await db.client.step.create({
      data: { runId: failed.runId, stepKey: "fetch", type: "email.fetch", status: "FAILED", error: "IMAP: connection refused" },
    });
    const partly = await run(replies, "DONE", 2.5, "1 item failed: note #1");
    await db.client.step.create({
      data: { runId: partly.runId, stepKey: "note", itemIndex: 0, type: "test.note", status: "FAILED", error: "refused" },
    });
    const waiting = await run(replies, "WAITING_FOR_USER", 1);
    const gate = await db.client.step.create({
      data: { runId: waiting.runId, stepKey: "sendGate", itemIndex: 0, type: "gate.act", status: "WAITING" },
    });
    await db.client.proposal.create({
      data: {
        userId,
        runId: waiting.runId,
        stepId: gate.stepId,
        stepKey: "send",
        itemIndex: 0,
        status: "PENDING_REVIEW",
        target: "ana@acme.test",
        originalPayload: {},
      },
    });
    await run(replies, "DONE", 30); // outside the window
    const own = await run(digest, "DONE", 0);

    const sent: string[] = [];
    const step = new DigestStep(db.client, { execute: (input) => (sent.push(input.text), Promise.resolve({ sent: true })) });
    const context: StepContext = {
      runId: own.runId,
      userId,
      pipelineId: "p",
      stepId: "s",
      stepKey: "digest",
      itemIndex: null,
      dryRun: false,
      recordUsage: () => undefined,
      attention: NO_ATTENTION,
    };
    const result = (await step.execute({ hours: 24 }, context)) as { sent: boolean; text: string };

    const lines = result.text.split("\n");
    expect(lines.slice(0, -1)).toEqual([
      "Storm · last 24 h",
      "Runs: 4 (1 failed, 2 done, 1 waiting for you)",
      "Waiting for you: 1 (Mail · Recruiter replies: 1)",
      "Failed:",
      "• Mail · Recruiter replies: fetch: IMAP: connection refused",
      "• Mail · Recruiter replies: 1 item failed: note #1",
    ]);
    // The month total depends on the date (2 hours ago may be last month).
    expect(lines[lines.length - 1]).toMatch(/^LLM: \$0\.0123 \(this month \$0\.0[01]\)$/);
    expect(sent).toEqual([result.text]);
  });

  it("M9-T5: lists the jobs waiting for the user to pick, best first, and recipes that broke", async () => {
    const jobs = await createVersion(db.client, userId, SIMPLE("Daily jobs"));
    await inApp(db, userId, jobs, "Jobs", "jobs");
    const waiting = await db.client.run.create({ data: { userId, pipelineVersionId: jobs, trigger: "schedule", status: "WAITING_FOR_USER" } });
    const gate = await db.client.step.create({ data: { runId: waiting.runId, stepKey: "shortlist", type: "gate.review", status: "WAITING" } });
    await db.client.proposal.create({
      data: {
        userId,
        runId: waiting.runId,
        stepId: gate.stepId,
        stepKey: "shortlist",
        target: "",
        originalPayload: {
          items: [
            { title: "Mid .NET Engineer", company: "Beta", score: 62 },
            { title: "Senior .NET Developer", company: "Acme", score: 91 },
            { title: "Lead .NET Engineer", company: "Gamma", score: 78 },
            { title: "Junior QA", score: 12 },
          ],
        },
      },
    });
    const made = (acronym: string) => db.client.recipe.create({ data: { userId, acronym, title: acronym, site: "dev.bg" } });
    const search = await made("dev_bg_search");
    const remote = await made("dev_bg_remote");
    const recipe = { userId, steps: {} };
    await db.client.recipeVersion.createMany({
      data: [
        { ...recipe, recipeId: search.recipeId, version: 1, brokenAt: new Date() },
        { ...recipe, recipeId: search.recipeId, version: 2 },
        { ...recipe, recipeId: remote.recipeId, version: 1, brokenAt: new Date(), brokenReason: "nothing matched" },
      ],
    });
    try {
      const step = new DigestStep(db.client, { execute: () => Promise.resolve({ sent: true }) });
      const text = await step.compose(userId, 24, "00000000-0000-0000-0000-000000000000");
      expect(text).toContain(
        "Waiting for you: 1 (Jobs · Daily jobs: 1)\n• To pick in Jobs · Daily jobs: 4, best: Senior .NET Developer · Acme (91); Lead .NET Engineer · Gamma (78); Mid .NET Engineer · Beta (62)",
      );
      // Only the latest version counts: v2 of dev_bg_search replaced the broken v1.
      expect(text).toContain("Broken recipes: dev_bg_remote v1 (Recipes page)");
    } finally {
      await db.client.recipe.deleteMany();
    }
  });

  // M73-T3
  it("a failure without a reason, cut at 200 characters, past ten in one line; reflection's suggestions; a recipe's fix waiting; no Telegram, refused", async () => {
    const daily = await createVersion(db.client, userId, SIMPLE("Daily"));
    const now = Date.now();
    const failedRun = (minutesAgo: number, summary?: string) =>
      db.client.run.create({
        data: {
          userId,
          pipelineVersionId: daily,
          trigger: "schedule",
          status: "FAILED",
          summary,
          startedAt: new Date(now - minutesAgo * 60_000),
        },
      });
    const quiet = await failedRun(60);
    await db.client.step.create({ data: { runId: quiet.runId, stepKey: "fetch", type: "email.fetch", status: "FAILED" } });
    await failedRun(59);
    for (let n = 1; n <= 9; n++) await failedRun(50 - n, n === 1 ? `failed 1 ${"x".repeat(250)}` : `failed ${n}`);
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: daily } });
    await db.client.pipelineSuggestion.create({ data: { userId, pipelineId, text: "Run it at 8" } });
    const recipe = await db.client.recipe.create({ data: { userId, acronym: "shop_prices", title: "Prices", site: "shop.example" } });
    await db.client.recipeVersion.create({
      data: { userId, recipeId: recipe.recipeId, version: 1, steps: {}, brokenAt: new Date(), proposed: {}, proposedAt: new Date() },
    });
    try {
      const text = await new DigestStep(db.client).compose(userId, 24, null);
      const lines = text.split("\n");
      const failed = lines.indexOf("Failed:");
      expect(lines.slice(failed + 1, failed + 4)).toEqual([
        "• Tests · Daily: fetch: failed",
        "• Tests · Daily: failed",
        `• Tests · Daily: failed 1 ${"x".repeat(191)}`,
      ]);
      expect(lines[failed + 10]).toBe("• Tests · Daily: failed 8");
      expect(lines[failed + 11]).toBe("• … and 1 more");
      expect(lines).toContain("Suggested by reflection: 0 rule(s), 1 pipeline change(s) (Rules page)");
      expect(lines).toContain("Broken recipes: shop_prices v1 (a fix waits for you) (Recipes page)");

      const context = {
        runId: "r",
        userId,
        pipelineId,
        stepId: "s",
        stepKey: "digest",
        itemIndex: null,
        dryRun: false,
        recordUsage: () => undefined,
        attention: NO_ATTENTION,
      };
      await expect(new DigestStep(db.client).execute({ hours: 24 }, context)).rejects.toThrow("notify.digest has no Telegram sender");
    } finally {
      await db.client.recipe.deleteMany();
    }
  });

  it("an item to pick is said by its title, subject or name, cut at 80 characters; the best three; one without a score after one scored 0; a list with none, its count; no runs, none", async () => {
    const picks = await createVersion(db.client, userId, SIMPLE("Picks"));
    expect((await new DigestStep(db.client).compose(userId, 24, null)).split("\n").slice(1, 3)).toEqual([
      "Runs: none",
      "Waiting for you: nothing",
    ]);
    const waiting = await db.client.run.create({
      data: { userId, pipelineVersionId: picks, trigger: "schedule", status: "WAITING_FOR_USER" },
    });
    const review = async (stepKey: string, originalPayload: object) => {
      const gate = await db.client.step.create({ data: { runId: waiting.runId, stepKey, type: "gate.review", status: "WAITING" } });
      await db.client.proposal.create({
        data: { userId, runId: waiting.runId, stepId: gate.stepId, stepKey, target: "", originalPayload },
      });
    };
    await review("none", {});
    await review("named", {
      items: [
        { title: 42, score: 3 },
        { subject: `Invoice ${"x".repeat(100)}`, score: 5 },
        { title: "Fourth", score: 1 },
        "not an item",
        null,
        ["nor this"],
        { name: "Ana", score: 4 },
      ],
    });
    await review("unscored", {
      items: [
        { title: "Plain", score: "high" },
        { title: "Scored", score: 0 },
      ],
    });
    const lines = (await new DigestStep(db.client).compose(userId, 24, null)).split("\n");
    expect(lines.slice(2, 6)).toEqual([
      "Waiting for you: 3 (Tests · Picks: 3)",
      "• To pick in Tests · Picks: 0",
      `• To pick in Tests · Picks: 4, best: Invoice ${"x".repeat(72)} (5); Ana (4); an item (3)`,
      "• To pick in Tests · Picks: 2, best: Scored (0); Plain",
    ]);
  });
});
