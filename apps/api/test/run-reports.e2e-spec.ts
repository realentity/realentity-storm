import { createPrismaConnection, runs, type PrismaConnection } from "@realentity/storm-db";
import { randomUUID } from "node:crypto";
import { testsApp } from "./support/in-app";

const DAY = 86_400_000;

// M74-T9d, one way in: what runs report goes through their resolver (`runs`), always the user's own: each pipeline's
// latest real run, a run's and a pipeline's cost, the spend since a day, where it went, and the topics' cost. Another
// user's rows are never counted, and what is before the window never is.
describe("the resolver of runs' reports: only the owner's (M74)", () => {
  let db: PrismaConnection;
  let mine: { userId: string };
  let theirs: { userId: string };

  beforeAll(async () => {
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mine = { userId: (await db.client.user.create({ data: { email: `mine-${stamp}@storm.test` } })).userId };
    theirs = { userId: (await db.client.user.create({ data: { email: `theirs-${stamp}@storm.test` } })).userId };
  });

  afterEach(async () => {
    const userIds = [mine.userId, theirs.userId];
    await db.client.run.deleteMany({ where: { userId: { in: userIds } } });
    await db.client.user.deleteMany({ where: { userId: { in: userIds } } });
  });

  afterAll(async () => {
    await db.close();
  });

  /** A pipeline of the owner's with one version: its id and its version's. */
  async function pipeline(owner: { userId: string }, name: string): Promise<{ pipelineId: string; versionId: string }> {
    const { pipelineId } = await db.client.pipeline.create({ data: { userId: owner.userId, name, acronym: name.toLowerCase(), appId: (await testsApp(db.client, owner.userId)).appId } });
    const { pipelineVersionId } = await db.client.pipelineVersion.create({ data: { pipelineId, version: 1, definition: {}, policy: {} } });
    return { pipelineId, versionId: pipelineVersionId };
  }

  async function run(
    owner: { userId: string },
    versionId: string,
    more: { dryRun?: boolean; status?: "DONE" | "FAILED" | "RUNNING"; startedAt?: Date; runId?: string } = {},
  ): Promise<string> {
    const { runId } = await db.client.run.create({
      data: {
        runId: more.runId,
        userId: owner.userId,
        pipelineVersionId: versionId,
        trigger: "manual",
        dryRun: more.dryRun ?? false,
        status: more.status ?? "DONE",
        startedAt: more.startedAt ?? new Date(),
      },
    });
    return runId;
  }

  /** An LLM usage: its cost, calls and models; null: none. */
  const usage = (costUsd: number, calls = 1, models?: string[]) => ({ costUsd, calls, ...(models ? { models } : {}) });

  async function step(
    runId: string,
    more: { type?: string; status?: "DONE" | "FAILED"; llmUsage?: object | null; startedAt?: Date } = {},
  ): Promise<void> {
    await db.client.step.create({
      data: {
        runId,
        stepKey: `s-${randomUUID().slice(0, 8)}`,
        type: more.type ?? "llm.generate",
        status: more.status ?? "DONE",
        llmUsage: more.llmUsage === null ? undefined : (more.llmUsage ?? undefined),
        startedAt: more.startedAt ?? new Date(),
      },
    });
  }

  describe("each pipeline's latest run", () => {
    it("is the latest real run of each of the user's pipelines, with its own failed steps only", async () => {
      const a = await pipeline(mine, "A");
      const b = await pipeline(mine, "B");
      const c = await pipeline(theirs, "C");
      const t0 = new Date(Date.now() - 3 * DAY);
      const t1 = new Date(Date.now() - 2 * DAY);
      const t2 = new Date(Date.now() - DAY);

      const old = await run(mine, a.versionId, { startedAt: t0, status: "FAILED" });
      await step(old, { status: "FAILED" });
      // Two at once: the greater id is the latest.
      const [low, high] = [randomUUID(), randomUUID()].sort();
      await run(mine, a.versionId, { startedAt: t1, runId: low });
      const latest = await run(mine, a.versionId, { startedAt: t1, runId: high });
      await step(latest, { status: "FAILED" });
      await step(latest, { status: "FAILED" });
      await step(latest, { status: "DONE" });
      await run(mine, a.versionId, { startedAt: t2, dryRun: true });
      // Another user's run of the version is no run of the user's.
      await run(theirs, a.versionId, { startedAt: t2, status: "RUNNING" });
      await run(mine, b.versionId, { startedAt: t2, dryRun: true });
      await run(theirs, c.versionId, { startedAt: t2 });

      expect(await runs.latestPerPipeline(db.client, mine)).toEqual([
        { pipelineId: a.pipelineId, runId: latest, status: "DONE", failedSteps: 2, startedAt: t1 },
      ]);
      expect((await runs.latestPerPipeline(db.client, theirs)).map((r) => r.pipelineId).sort()).toEqual([a.pipelineId, c.pipelineId].sort());
    });

    it("is one per pipeline, in the pipelines' order", async () => {
      const ps = [await pipeline(mine, "P1"), await pipeline(mine, "P2"), await pipeline(mine, "P3")];
      for (const [i, p] of ps.entries()) {
        await run(mine, p.versionId, { startedAt: new Date(Date.now() - (i + 2) * DAY) });
        await run(mine, p.versionId, { startedAt: new Date(Date.now() - (i + 1) * DAY), status: "FAILED" });
      }
      const rows = await runs.latestPerPipeline(db.client, mine);
      expect(rows.map((r) => r.pipelineId)).toEqual(ps.map((p) => p.pipelineId).sort());
      expect(rows.map((r) => r.status)).toEqual(["FAILED", "FAILED", "FAILED"]);
    });
  });

  describe("a run's cost", () => {
    it("is the sum of its steps' usage, of the user's runs only", async () => {
      const a = await pipeline(mine, "A");
      const c = await pipeline(theirs, "C");
      const one = await run(mine, a.versionId);
      await step(one, { llmUsage: usage(0.25) });
      await step(one, { llmUsage: usage(0.5) });
      await step(one, { llmUsage: null });
      const unused = await run(mine, a.versionId);
      await step(unused, { llmUsage: null });
      const empty = await run(mine, a.versionId);
      const other = await run(theirs, c.versionId);
      await step(other, { llmUsage: usage(9) });
      // A run of the user's not asked for isn't counted.
      const notAsked = await run(mine, a.versionId);
      await step(notAsked, { llmUsage: usage(3) });

      const costs = await runs.costs(db.client, mine, [one, unused, empty, other]);
      expect([...costs.entries()].sort()).toEqual([[one, 0.75], [unused, 0]].sort());
      expect([...(await runs.costs(db.client, theirs, [one, other])).entries()]).toEqual([[other, 9]]);
      expect((await runs.costs(db.client, mine, [])).size).toBe(0);
    });
  });

  describe("a pipeline's cost", () => {
    it("is each of its runs since the day asked, dry or not, the user's only", async () => {
      const a = await pipeline(mine, "A");
      const b = await pipeline(mine, "B");
      const since = new Date(Date.now() - 10 * DAY);

      const real = await run(mine, a.versionId, { startedAt: new Date(since.getTime() + DAY) });
      await step(real, { llmUsage: usage(0.25) });
      await step(real, { llmUsage: usage(0.5) });
      const dry = await run(mine, a.versionId, { dryRun: true, startedAt: since });
      await step(dry, { llmUsage: usage(0.125) });
      await run(mine, a.versionId, { startedAt: new Date(since.getTime() + 2 * DAY) });
      const before = await run(mine, a.versionId, { startedAt: new Date(since.getTime() - 1) });
      await step(before, { llmUsage: usage(4) });
      const otherPipeline = await run(mine, b.versionId);
      await step(otherPipeline, { llmUsage: usage(8) });
      const otherUser = await run(theirs, a.versionId);
      await step(otherUser, { llmUsage: usage(16) });

      const rows = await runs.costsOfPipeline(db.client, mine, a.pipelineId, since);
      expect(rows.sort((x, y) => x.cost - y.cost)).toEqual([
        { dryRun: false, cost: 0 },
        { dryRun: true, cost: 0.125 },
        { dryRun: false, cost: 0.75 },
      ]);
      expect(await runs.costsOfPipeline(db.client, theirs, a.pipelineId, since)).toEqual([{ dryRun: false, cost: 16 }]);
    });
  });

  /** The user's LLM spend of each kind: a step, a reflection, a builder message, a topic backfill. */
  async function spend(owner: { userId: string }, at: Date, u: object | null, stepType = "llm.generate"): Promise<void> {
    const p = await pipeline(owner, `S${randomUUID().slice(0, 6)}`);
    const runId = await run(owner, p.versionId, { startedAt: at });
    await step(runId, { type: stepType, llmUsage: u, startedAt: at });
    await db.client.reflection.create({ data: { userId: owner.userId, since: at, until: at, decisions: 0, startedAt: at, llmUsage: u ?? undefined } });
    const chat = await db.client.builderChat.create({ data: { userId: owner.userId, model: "m", effort: "low" } });
    await db.client.builderMessage.create({ data: { builderChatId: chat.builderChatId, role: "assistant", text: "-", dateCreated: at, llmUsage: u ?? undefined } });
    const topic = await db.client.topic.create({ data: { userId: owner.userId, name: `T${randomUUID().slice(0, 6)}`, acronym: `t_${randomUUID().slice(0, 6)}` } });
    await db.client.topicBackfill.create({ data: { userId: owner.userId, topicId: topic.topicId, months: 1, dateCreated: at, llmUsage: u ?? undefined } });
  }

  describe("the spend", () => {
    it("adds up the user's steps, reflections, builder chats and topic backfills since the time asked", async () => {
      const since = new Date(Date.now() - 5 * DAY);
      await spend(mine, since, usage(0.5));
      await spend(mine, new Date(since.getTime() + DAY), usage(0.25));
      await spend(mine, new Date(since.getTime() + DAY), { calls: 1 });
      await spend(mine, new Date(since.getTime() - 1), usage(100));
      await spend(theirs, new Date(since.getTime() + DAY), usage(1000));
      expect(await runs.spentSince(db.client, mine, since)).toBeCloseTo(4 * 0.75, 9);
      expect(await runs.spentSince(db.client, theirs, since)).toBeCloseTo(4 * 1000, 9);
      expect(await runs.spentSince(db.client, mine, new Date(Date.now() + DAY))).toBe(0);
    });

    it("by where it went: each kind and model, their calls and cost, the most first, none of nothing", async () => {
      const since = new Date(Date.now() - 5 * DAY);
      const at = new Date(since.getTime() + DAY);
      const p = await pipeline(mine, "A");
      const runId = await run(mine, p.versionId, { startedAt: at });
      await step(runId, { type: "llm.score", llmUsage: usage(0.5, 2, ["haiku"]), startedAt: at });
      await step(runId, { type: "llm.score", llmUsage: usage(0.25, 1, ["haiku"]), startedAt: at });
      await step(runId, { type: "llm.score", llmUsage: usage(0.125, 3, ["haiku", "sonnet"]), startedAt: at });
      await step(runId, { type: "llm.generate", llmUsage: usage(2, 4), startedAt: at });
      await step(runId, { type: "llm.free", llmUsage: usage(0, 1, ["haiku"]), startedAt: at });
      await step(runId, { type: "llm.old", llmUsage: usage(50, 1, ["haiku"]), startedAt: new Date(since.getTime() - 1) });
      await db.client.reflection.create({ data: { userId: mine.userId, since: at, until: at, decisions: 0, startedAt: at, llmUsage: usage(1, 1, ["opus"]) } });
      const chat = await db.client.builderChat.create({ data: { userId: mine.userId, model: "m", effort: "low" } });
      await db.client.builderMessage.create({ data: { builderChatId: chat.builderChatId, role: "assistant", text: "-", dateCreated: at, llmUsage: usage(0.0625, 5, ["opus"]) } });
      const topic = await db.client.topic.create({ data: { userId: mine.userId, name: "Topic", acronym: "topic" } });
      await db.client.topicBackfill.create({ data: { userId: mine.userId, topicId: topic.topicId, months: 1, dateCreated: at, llmUsage: usage(0.03125, 1, ["haiku"]) } });
      await spend(theirs, at, usage(500, 1, ["haiku"]), "llm.score");
      // Before the window: a reflection, a builder message and a backfill too.
      const before = new Date(since.getTime() - 1);
      await db.client.reflection.create({ data: { userId: mine.userId, since: before, until: before, decisions: 0, startedAt: before, llmUsage: usage(64, 1, ["opus"]) } });
      await db.client.builderMessage.create({ data: { builderChatId: chat.builderChatId, role: "assistant", text: "-", dateCreated: before, llmUsage: usage(64, 1, ["opus"]) } });
      await db.client.topicBackfill.create({ data: { userId: mine.userId, topicId: topic.topicId, months: 1, dateCreated: before, llmUsage: usage(64, 1, ["haiku"]) } });

      expect(await runs.spentBySourceSince(db.client, mine, since)).toEqual([
        { source: "llm.generate", model: "unknown", calls: 4, costUsd: 2 },
        { source: "reflection", model: "opus", calls: 1, costUsd: 1 },
        { source: "llm.score", model: "haiku", calls: 3, costUsd: 0.75 },
        { source: "llm.score", model: "haiku + sonnet", calls: 3, costUsd: 0.125 },
        { source: "builder", model: "opus", calls: 5, costUsd: 0.0625 },
        { source: "topic backfill", model: "haiku", calls: 1, costUsd: 0.03125 },
      ]);
    });
  });

  describe("the topics' cost", () => {
    it("is each of the user's topics' upkeep and backfills since the day asked, the most first, none of nothing", async () => {
      const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
      const since = new Date(today.getTime() - 5 * DAY + 3_600_000); // within its day: the upkeep counts by day
      const topic = async (owner: { userId: string }, name: string) =>
        (await db.client.topic.create({ data: { userId: owner.userId, name, acronym: name.toLowerCase() } })).topicId;
      const [one, two, idle] = [await topic(mine, "One"), await topic(mine, "Two"), await topic(mine, "Idle")];
      const other = await topic(theirs, "Other");
      const upkeep = (owner: { userId: string }, topicId: string, day: Date, source: string, costUsd: number) =>
        db.client.topicCost.create({ data: { userId: owner.userId, topicId, day, source, costUsd } });
      const backfill = (owner: { userId: string }, topicId: string, at: Date, u: object) =>
        db.client.topicBackfill.create({ data: { userId: owner.userId, topicId, months: 1, dateCreated: at, llmUsage: u } });

      await upkeep(mine, one, new Date(today.getTime() - 5 * DAY), "topic.match", 0.25);
      await upkeep(mine, one, today, "topic.extract", 0.5);
      await upkeep(mine, one, new Date(today.getTime() - 6 * DAY), "topic.match", 64);
      await backfill(mine, one, new Date(since.getTime() + DAY), usage(0.125));
      await backfill(mine, one, new Date(since.getTime() - 1), usage(32));
      await upkeep(mine, two, today, "topic.match", 2);
      await backfill(mine, two, new Date(since.getTime() + DAY), { calls: 1 });
      await upkeep(mine, idle, today, "topic.match", 0);
      await upkeep(theirs, other, today, "topic.match", 128);

      expect(await runs.topicCostsSince(db.client, mine, since)).toEqual([
        { topicId: two, name: "Two", costUsd: 2 },
        { topicId: one, name: "One", costUsd: 0.875 },
      ]);
      expect(await runs.topicCostsSince(db.client, theirs, since)).toEqual([{ topicId: other, name: "Other", costUsd: 128 }]);
    });
  });
});
