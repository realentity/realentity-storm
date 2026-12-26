import { batchHash, KeyRing, seal } from "@realentity/storm-crypto";
import { createPrismaConnection, type PrismaConnection, type RunStatus } from "@realentity/storm-db";
import { emptyUsage, ModelRouter, type LlmClient } from "@realentity/storm-llm";
import { JobQueue, QUEUES, type EventJob } from "@realentity/storm-queue";
import { AppDefinitionSchema } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { JobHandlers } from "../src/jobs/job-handlers";
import { LaterStarts } from "../src/runner/later";
import { ProposalNotifier } from "../src/jobs/proposal-notifier";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { EmailClassifyStep } from "../src/steps/email-steps";
import { MAX_CHAIN_DEPTH, Triggers } from "../src/runner/triggers";
import { catalog, Counting, createVersion, JOBS } from "./support/test-steps";

const SEARCH = `
title: Search
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
`;

const AFTER_SEARCH = `
title: After search
trigger: { on: run.finished, pipeline: search }
steps:
  - id: note
    type: test.note
    with: { text: "{{trigger.pipeline}} {{trigger.status}}: {{trigger.outputs.search.items}}" }
`;

const LOOP = `
title: Loop
trigger: { on: run.finished, pipeline: loop }
steps:
  - id: note
    type: test.note
    with: { text: "again" }
`;

const HOOK = (auth: string) => `
title: Hook
trigger: { webhook: ${auth} }
steps:
  - id: note
    type: test.note
    with: { text: "{{trigger.event}}: {{trigger.body.ref}}" }
`;

const REPLY = `
title: Replies
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: reply
    type: test.send
    forEach: "{{search.items}}"
    with: { to: "{{item.recruiter}}", body: "Thanks for {{item.title}}" }
`;

/** The Bot API, as far as the notifier uses it: every call kept, each message given the next id. */
class FakeTelegram {
  calls: { method: string; body: Record<string, unknown> }[] = [];
  readonly fetch: typeof fetch = (input, init) => {
    const method = (input as string).split("/").pop()!;
    this.calls.push({ method, body: JSON.parse(init?.body as string) as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: this.calls.length } })));
  };
}

describe("M12: event and webhook triggers", () => {
  let db: PrismaConnection;
  let userId: string;
  let queue: JobQueue;
  let keys: KeyRing;
  let search: Counting, note: Counting, send: Counting;
  let runner: PipelineRunner;
  let triggers: Triggers;
  let telegram: FakeTelegram;
  let handlers: JobHandlers;
  let events: EventJob[];

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
    keys = KeyRing.fromEnv(process.env);
  });

  beforeEach(async () => {
    events = [];
    search = new Counting("test.search", () => ({ items: JOBS }));
    note = new Counting("test.note", (input) => ({ text: input.text }));
    send = new Counting("test.send", () => ({ messageId: "m-1" }));
    runner = new PipelineRunner(
      db.client,
      catalog,
      new ExecutorRegistry([search, note, send]),
      undefined,
      undefined,
      undefined,
      async (event) => {
        events.push(event);
        await queue.enqueueEvent(event);
      },
    );
    triggers = new Triggers(db.client, runner, queue, keys);
    telegram = new FakeTelegram();
    const notifier = new ProposalNotifier(db.client, { botToken: "1:x", chatId: "42" }, "https://storm.test", telegram.fetch);
    handlers = new JobHandlers(db.client, runner, queue, undefined, undefined, undefined, undefined, { triggers, notifier });
    for (const name of Object.values(QUEUES)) await queue.boss.deleteAllJobs(name);
  });

  afterEach(async () => {
    for (const name of Object.values(QUEUES)) await queue.boss.offWork(name);
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.userSetting.deleteMany();
    await db.client.scheduledStart.deleteMany();
  });

  afterAll(async () => {
    await queue.stop();
    await db.close();
  });

  /** Saved and enabled, as a pipeline that runs on its trigger. */
  async function enabled(source: string): Promise<string> {
    const versionId = await createVersion(db.client, userId, source);
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
    await db.client.pipeline.update({ where: { pipelineId }, data: { enabled: true } });
    return versionId;
  }

  /** M74-T2c2: as the api binds it: what it names, by id (`pipelines`, by acronym). */
  async function holding(versionId: string, pipelines: Record<string, string>): Promise<string> {
    await db.client
      .$executeRaw`UPDATE "PipelineVersions" SET definition = definition || ${JSON.stringify({ refs: { pipelines } })}::jsonb WHERE "pipelineVersionId" = ${versionId}::uuid`;
    return versionId;
  }

  async function runsOf(name: string) {
    return db.client.run.findMany({ where: { pipelineVersion: { pipeline: { name } } }, orderBy: { startedAt: "asc" } });
  }

  async function until(check: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  const finished =
    (name: string, status: RunStatus = "DONE") =>
    async () =>
      (await runsOf(name)).some((r) => r.status === status);

  it("M12-I1: Search finishes → After search runs with its outputs in {{trigger}}", async () => {
    await handlers.consume({ concurrency: 1, pollingIntervalSeconds: 0.5 });
    // M74-T2c2: saved after the one it names, so it is bound to it by its acronym.
    const searchVersion = await enabled(SEARCH);
    await enabled(AFTER_SEARCH);
    const runId = await runner.start(searchVersion, { trigger: "manual" });
    await queue.enqueueRun({ runId, headed: false });

    await until(finished("After search"), "After search to finish");
    const [after] = await runsOf("After search");
    expect(after).toMatchObject({ trigger: "event", chainDepth: 1, triggeredByRunId: runId });
    expect(note.calls).toEqual([{ text: `Search DONE: ${JSON.stringify(JOBS)}` }]);
  });

  // M72-T10 (references by id): nothing binds itself later
  it("follows the pipeline it holds by id, whatever finishes under its name; one it holds none for follows none", async () => {
    const searchId = randomUUID();
    const holds = async (source: string, pipelines: Record<string, string>) => holding(await enabled(source), pipelines);
    const bound = await holds(AFTER_SEARCH, { search: searchId });
    await holds(AFTER_SEARCH.replace("title: After search", "title: After search too"), {});
    const event = (pipelineId: string): EventJob => ({
      userId,
      event: "run.finished",
      data: { pipeline: "Search", status: "DONE", outputs: {} },
      source: { runId: randomUUID(), pipelineId, depth: 0 },
    });

    expect(await triggers.fire(event(randomUUID()))).toEqual([]);
    const started = await triggers.fire(event(searchId));
    expect(await db.client.run.findMany({ where: { runId: { in: started } }, select: { pipelineVersionId: true } })).toEqual([{ pipelineVersionId: bound }]);
  });

  it("starts only enabled pipelines whose filter matches, and nothing with the kill switch on", async () => {
    const source = { runId: "00000000-0000-4000-8000-000000000001", pipelineId: "00000000-0000-4000-8000-000000000002", depth: 0 };
    const versionId = await holding(await createVersion(db.client, userId, AFTER_SEARCH), { search: source.pipelineId });
    const event = (data: Record<string, unknown>, from = source): EventJob => ({ userId, event: "run.finished", data, source: from });
    // Saved but not enabled.
    expect(await triggers.fire(event({ pipeline: "Search", status: "DONE", outputs: {} }))).toEqual([]);

    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
    await db.client.pipeline.update({ where: { pipelineId }, data: { enabled: true } });
    expect(await triggers.fire(event({ pipeline: "Search", status: "FAILED", outputs: {} }))).toEqual([]);
    // Another pipeline finished, though under the name it follows.
    const other = { ...source, pipelineId: "00000000-0000-4000-8000-000000000003" };
    expect(await triggers.fire(event({ pipeline: "Search", status: "DONE", outputs: {} }, other))).toEqual([]);

    await db.client.userSetting.create({ data: { userId, paused: true } });
    expect(await triggers.fire(event({ pipeline: "Search", status: "DONE", outputs: {} }))).toEqual([]);
    await db.client.userSetting.update({ where: { userId }, data: { paused: false } });
    expect(await triggers.fire(event({ pipeline: "Search", status: "DONE", outputs: {} }))).toHaveLength(1);
  });

  // M39-T3: what an event is about is matched by the ids the version was saved with, so a rename breaks nothing
  it("matches the pipeline and the App by id: renamed, they still start it; another of the old name doesn't", async () => {
    const searchId = "00000000-0000-4000-8000-0000000000a1";
    // As the api saves it (M39-T2): the pipeline it names, by id.
    await holding(await enabled(AFTER_SEARCH), { search: searchId });
    const finishedBy = (pipelineId: string, name: string): EventJob => ({
      userId,
      event: "run.finished",
      data: { pipeline: name, status: "DONE", outputs: {} },
      source: { runId: "00000000-0000-4000-8000-000000000001", pipelineId, depth: 0 },
    });
    expect(await triggers.fire(finishedBy(searchId, "Search renamed"))).toHaveLength(1);
    expect(await triggers.fire(finishedBy("00000000-0000-4000-8000-0000000000b2", "Search"))).toEqual([]);

    const appId = "00000000-0000-4000-8000-0000000000c3";
    const shelf = AppDefinitionSchema.parse({
      title: "Shelf",
      types: { book: { key: "isbn", fields: { isbn: { type: "text", required: true } } } },
    });
    const watcher = await createVersion(
      db.client,
      userId,
      `title: Watch books\napp: shelf\ntrigger: { on: entity.changed, type: book }\nsteps:\n  - id: note\n    type: test.note\n    with: { text: "{{trigger.key}}" }\n`,
      undefined,
      { app: shelf },
    );
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: watcher } });
    await db.client.pipeline.update({ where: { pipelineId }, data: { enabled: true } });
    await db.client
      .$executeRaw`UPDATE "PipelineVersions" SET definition = definition || ${JSON.stringify({ refs: { appId, pipelines: {} } })}::jsonb WHERE "pipelineVersionId" = ${watcher}::uuid`;
    const changed = (app: string, id: string): EventJob => ({
      userId,
      event: "entity.changed",
      data: { app, appId: id, type: "book", key: "978-0", changed: ["title"] },
      source: { depth: 0 },
    });
    expect(await triggers.fire(changed("Library", appId))).toHaveLength(1);
    expect(await triggers.fire(changed("Shelf", "00000000-0000-4000-8000-0000000000d4"))).toEqual([]);
  });

  it("M12-S5: a pipeline never runs on its own event, and chains stop at depth 3", async () => {
    await handlers.consume({ concurrency: 1, pollingIntervalSeconds: 0.5 });
    const loop = await enabled(LOOP);
    const runId = await runner.start(loop, { trigger: "manual" });
    // Bound to itself (as a save after its first would bind it): still never started by its own run.
    const { pipelineId: loopId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: loop } });
    await holding(loop, { loop: loopId });
    await queue.enqueueRun({ runId, headed: false });
    await until(async () => events.length === 1, "the run.finished event");
    // Let the event be handled: it must start nothing.
    await until(
      async () =>
        (
          await db.client.$queryRaw<
            { n: bigint }[]
          >`SELECT count(*) AS n FROM pgboss.job WHERE name = ${QUEUES.events} AND state = 'completed'`
        )[0].n > 0n,
      "the event to be handled",
    );
    expect(await runsOf("Loop")).toHaveLength(1);

    await holding(await enabled(AFTER_SEARCH), { search: "00000000-0000-4000-8000-000000000002" });
    const deep = (depth: number): EventJob => ({
      userId,
      event: "run.finished",
      data: { pipeline: "Search", status: "DONE", outputs: {} },
      source: { runId, pipelineId: "00000000-0000-4000-8000-000000000002", depth },
    });
    expect(await triggers.fire(deep(MAX_CHAIN_DEPTH))).toEqual([]);
    const [started] = await triggers.fire(deep(MAX_CHAIN_DEPTH - 1));
    expect(await db.client.run.findUniqueOrThrow({ where: { runId: started } })).toMatchObject({ chainDepth: MAX_CHAIN_DEPTH });
  });

  it("dry runs trigger nothing", async () => {
    await enabled(AFTER_SEARCH);
    const runId = await runner.start(await enabled(SEARCH), { trigger: "dry-run", dryRun: true });
    expect(await runner.advance(runId)).toBe("DONE");
    expect(events).toEqual([]);
  });

  // M73-T2: the filters and the refusals the other tests didn't reach
  describe("what starts what", () => {
    const noting = (title: string, trigger: string) =>
      `title: ${title}\ntrigger: ${trigger}\nsteps:\n  - id: note\n    type: test.note\n    with: { text: hi }\n`;
    const event = (name: string, data: Record<string, unknown>, depth = 0): EventJob => ({ userId, event: name as EventJob["event"], data, source: { depth } });
    const startedBy = async (job: EventJob) =>
      (await db.client.run.findMany({ where: { runId: { in: await triggers.fire(job) } }, include: { pipelineVersion: { include: { pipeline: true } } } }))
        .map((r) => r.pipelineVersion.pipeline.name)
        .sort();

    it("recipe.broken: a pipeline for one site starts for that site only; one for any site, for every site", async () => {
      await enabled(noting("Jobs site", "{ on: recipe.broken, site: jobs.example.org }"));
      await enabled(noting("Any site", "{ on: recipe.broken }"));
      expect(await startedBy(event("recipe.broken", { site: "jobs.example.org" }))).toEqual(["Any site", "Jobs site"]);
      expect(await startedBy(event("recipe.broken", { site: "other.example.org" }))).toEqual(["Any site"]);
    });

    it("email.classified: a pipeline for some labels starts for those only; one for any label, for every label", async () => {
      await enabled(noting("Leads", "{ on: email.classified, label: [lead, offer] }"));
      await enabled(noting("Every email", "{ on: email.classified }"));
      expect(await startedBy(event("email.classified", { label: "offer" }))).toEqual(["Every email", "Leads"]);
      expect(await startedBy(event("email.classified", { label: "newsletter" }))).toEqual(["Every email"]);
    });

    it("what only Storm starts, an event of its name starts nothing: flow.later, an entity's button, a bot command", async () => {
      await enabled(noting("Later", "{ on: flow.later }"));
      // An entity's button is only in an App.
      const shelf = AppDefinitionSchema.parse({ title: "Shelf", types: { book: { key: "isbn", fields: { isbn: { type: "text", required: true } } } } });
      const button = await createVersion(db.client, userId, noting("Button", "{ on: entity.action, type: book }").replace("steps:", "app: shelf\nsteps:"), undefined, { app: shelf });
      await db.client.pipeline.updateMany({ where: { versions: { some: { pipelineVersionId: button } } }, data: { enabled: true } });
      await enabled(noting("Command", '{ on: telegram.command, command: milk, description: "Add milk" }'));
      expect(await triggers.fire(event("flow.later", {}))).toEqual([]);
      expect(await triggers.fire(event("entity.action", { type: "book" }))).toEqual([]);
      expect(await triggers.fire(event("telegram.command", { command: "milk" }))).toEqual([]);
      expect(await db.client.run.count()).toBe(0);
    });

    it("entity.changed for a stage: only a move into that stage starts it, not another change of the item", async () => {
      const appId = "00000000-0000-4000-8000-0000000000e5";
      const shelf = AppDefinitionSchema.parse({ title: "Shelf", types: { book: { key: "isbn", fields: { isbn: { type: "text", required: true } } } } });
      const watcher = await createVersion(db.client, userId, noting("Read books", "{ on: entity.changed, type: book }").replace("steps:", "app: shelf\nsteps:"), undefined, { app: shelf });
      await db.client.pipeline.updateMany({ where: { versions: { some: { pipelineVersionId: watcher } } }, data: { enabled: true } });
      // As a type with stages saves it: the stage it watches, and its App by id.
      const saved = { trigger: { on: "entity.changed", type: "book", stage: "read" }, refs: { appId, pipelines: {} } };
      await db.client.$executeRaw`UPDATE "PipelineVersions" SET definition = definition || ${JSON.stringify(saved)}::jsonb WHERE "pipelineVersionId" = ${watcher}::uuid`;
      const changed = (stage: unknown) => event("entity.changed", { appId, type: "book", key: "978-0", changed: ["title"], stage });
      expect(await triggers.fire(changed(null))).toEqual([]);
      expect(await triggers.fire(changed({ from: "new", to: "reading" }))).toEqual([]);
      expect(await triggers.fire(changed({ from: "reading", to: "read" }))).toHaveLength(1);
    });

    // M12-T1: what emits it, end to end: email.classify labels each email, and a pipeline acting on a label starts
    it("email.classified: each email email.classify labels starts the pipelines acting on its label, with the email", async () => {
      const email = (uid: number, from: string, subject: string) => ({
        uid,
        messageId: `<${uid}@mail.test>`,
        threadId: `<${uid}@mail.test>`,
        inReplyTo: null,
        references: [],
        from,
        fromName: null,
        replyTo: from,
        to: ["me@mail.test"],
        cc: [],
        subject,
        date: "2026-12-01T09:00:00.000Z",
        text: "Hello",
        attachments: [],
        account: null,
      });
      // The model: the first email a lead, the second not.
      const llm: LlmClient = {
        structured: (request) => {
          const indexes = [...request.prompt.matchAll(/<email index="(\d+)">/g)].map((m) => Number(m[1]));
          const results = indexes.map((index) => ({ index, label: index === 0 ? "lead" : "skip", reason: index === 0 ? "asks for a quote" : "a newsletter" }));
          return Promise.resolve({ output: request.schema.parse({ results }), usage: emptyUsage() });
        },
      };
      await enabled(noting("Leads", "{ on: email.classified, label: [lead] }"));
      await enabled(noting("Every email", "{ on: email.classified }"));
      const fired: EventJob[] = [];
      const classifying = new PipelineRunner(
        db.client,
        catalog,
        new ExecutorRegistry([new EmailClassifyStep(llm, new ModelRouter(() => Promise.resolve(null))), note]),
        undefined,
        undefined,
        undefined,
        (job) => Promise.resolve(void fired.push(job)),
      );
      const source = `title: Triage\ntrigger: { on: flow.later }\nsteps:\n  - id: triage\n    type: email.classify\n    with: { messages: "{{trigger.data.messages}}", instruction: "Leads", labels: [lead, skip], keep: [lead] }\n`;
      const messages = [email(1, "ana@client.test", "A quote, please"), email(2, "news@shop.test", "This week")];
      const runId = await classifying.start(await createVersion(db.client, userId, source), { trigger: "event", triggerData: { data: { messages } } });
      expect(await classifying.advance(runId)).toBe("DONE");

      // The run's own run.finished goes the same way; the emails' events are these.
      const classified = fired.filter((job) => job.event === "email.classified");
      expect(classified.map((job) => [job.event, job.data.label, (job.data.message as { subject: string }).subject, job.source.runId])).toEqual([
        ["email.classified", "lead", "A quote, please", runId],
        ["email.classified", "skip", "This week", runId],
      ]);
      const started: string[] = [];
      for (const job of classified) started.push(...(await triggers.fire(job)));
      const runs = await db.client.run.findMany({ where: { runId: { in: started } }, include: { pipelineVersion: { include: { pipeline: true } } } });
      expect(runs.map((r) => [r.pipelineVersion.pipeline.name, (r.triggerData as { label: string }).label]).sort()).toEqual([
        ["Every email", "lead"],
        ["Every email", "skip"],
        ["Leads", "lead"],
      ]);
      expect(runs.find((r) => r.pipelineVersion.pipeline.name === "Leads")).toMatchObject({
        chainDepth: 1,
        triggeredByRunId: runId,
        triggerData: { label: "lead", reason: "asks for a quote", message: { from: "ana@client.test", subject: "A quote, please" } },
      });

      // A dry run (Try) emits nothing; a run deep in a chain carries its depth, so what it would start past the limit doesn't.
      fired.length = 0;
      const dry = await classifying.start(await createVersion(db.client, userId, source), { trigger: "dry-run", dryRun: true, triggerData: { data: { messages } } });
      expect(await classifying.advance(dry)).toBe("DONE");
      expect(fired).toEqual([]);
      const deep = await classifying.start(await createVersion(db.client, userId, source), {
        trigger: "event",
        triggerData: { data: { messages } },
        chainDepth: MAX_CHAIN_DEPTH,
      });
      expect(await classifying.advance(deep)).toBe("DONE");
      const deepClassified = fired.filter((job) => job.event === "email.classified");
      expect(deepClassified.map((job) => job.source.depth)).toEqual([MAX_CHAIN_DEPTH, MAX_CHAIN_DEPTH]);
      expect(await triggers.fire(deepClassified[0])).toEqual([]);
    });

    it("a failure to start is not taken for a paused App: it is thrown, so the event is tried again", async () => {
      await enabled(noting("Any site", "{ on: recipe.broken }"));
      const failing = new Triggers(db.client, { start: () => Promise.reject(new Error("the database went away")) } as unknown as PipelineRunner, queue, keys);
      await expect(failing.fire(event("recipe.broken", { site: "jobs.example.org" }))).rejects.toThrow("the database went away");
    });

    describe("flow.later", () => {
      let later: LaterStarts;
      beforeEach(() => {
        later = new LaterStarts(db.client, { enqueueLater: () => Promise.resolve() });
        triggers = new Triggers(db.client, runner, queue, keys, later);
      });

      /** A start due now, as flow.later leaves it; by the run given, if any. */
      async function due(versionId: string, scheduledByRunId: string | null = null) {
        const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
        return db.client.scheduledStart.create({ data: { userId, pipelineId, data: {}, fireAt: new Date(), scheduledByRunId } });
      }
      const outcome = (scheduledStartId: string) => db.client.scheduledStart.findUniqueOrThrow({ where: { scheduledStartId } });

      it("starts nothing past the chain's depth: skipped, saying why", async () => {
        const versionId = await enabled(noting("Later", "{ on: flow.later }"));
        const deep = await runner.start(versionId, { trigger: "event", chainDepth: MAX_CHAIN_DEPTH });
        const row = await due(versionId, deep);
        expect(await triggers.fireLater({ scheduledStartId: row.scheduledStartId })).toBeNull();
        expect(await outcome(row.scheduledStartId)).toMatchObject({ status: "SKIPPED", reason: `${MAX_CHAIN_DEPTH} triggered runs in a chain already` });

        const shallow = await runner.start(versionId, { trigger: "event", chainDepth: MAX_CHAIN_DEPTH - 1 });
        const next = await due(versionId, shallow);
        const runId = await triggers.fireLater({ scheduledStartId: next.scheduledStartId });
        expect(await db.client.run.findUniqueOrThrow({ where: { runId: runId! } })).toMatchObject({ chainDepth: MAX_CHAIN_DEPTH, triggeredByRunId: shallow });
      });

      it("skips a pipeline whose trigger changed since: started by another event now", async () => {
        const versionId = await enabled(noting("Later", "{ on: flow.later }"));
        const row = await due(versionId);
        await db.client
          .$executeRaw`UPDATE "PipelineVersions" SET definition = jsonb_set(definition, '{trigger}', '{"on":"recipe.broken"}') WHERE "pipelineVersionId" = ${versionId}::uuid`;
        expect(await triggers.fireLater({ scheduledStartId: row.scheduledStartId })).toBeNull();
        expect(await outcome(row.scheduledStartId)).toMatchObject({ status: "SKIPPED", reason: '"Later" isn\'t triggered by flow.later any more' });
        expect(await db.client.run.count()).toBe(0);
      });

      it("without flow.later's starts, none is claimed", async () => {
        const row = await due(await enabled(noting("Later", "{ on: flow.later }")));
        expect(await new Triggers(db.client, runner, queue, keys).fireLater({ scheduledStartId: row.scheduledStartId })).toBeNull();
        expect(await outcome(row.scheduledStartId)).toMatchObject({ status: "PENDING" });
      });
    });
  });

  describe("webhooks", () => {
    async function hook(auth: "hmac-sha256" | "token"): Promise<{ webhookId: string; secret: string }> {
      const versionId = await enabled(HOOK(auth));
      const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
      const webhookId = randomBytes(32).toString("base64url");
      const secret = randomBytes(32).toString("base64url");
      await db.client.webhook.create({
        data: {
          webhookId,
          userId,
          pipelineId,
          secretHash: createHash("sha256").update(secret).digest("hex"),
          ...seal(keys, webhookId, secret),
        },
      });
      return { webhookId, secret };
    }

    const call = (webhookId: string, body: string, signature: string | null) => ({
      webhookId,
      body: Buffer.from(body).toString("base64"),
      signature,
      event: "push",
      receivedAt: new Date().toISOString(),
    });

    it("M12-I2: a GitHub-signed call starts a run with the body as {{trigger.body}}", async () => {
      const { webhookId, secret } = await hook("hmac-sha256");
      const body = JSON.stringify({ ref: "refs/heads/main" });
      const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
      const runId = await triggers.webhook(call(webhookId, body, signature));
      expect(runId).not.toBeNull();
      expect(await runner.advance(runId!)).toBe("DONE");
      expect(note.calls).toEqual([{ text: "push: refs/heads/main" }]);
      expect(await db.client.run.findUniqueOrThrow({ where: { runId: runId! } })).toMatchObject({ trigger: "webhook" });
      expect((await db.client.webhook.findUniqueOrThrow({ where: { webhookId } })).lastCalledAt).not.toBeNull();
    });

    it("M12-S1: a wrong or missing signature, or another body under a right one, starts nothing", async () => {
      const { webhookId, secret } = await hook("hmac-sha256");
      const body = JSON.stringify({ ref: "refs/heads/main" });
      const signed = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
      expect(await triggers.webhook(call(webhookId, body, null))).toBeNull();
      expect(await triggers.webhook(call(webhookId, body, `sha256=${"0".repeat(64)}`))).toBeNull();
      expect(await triggers.webhook(call(webhookId, JSON.stringify({ ref: "refs/heads/evil" }), signed))).toBeNull();
      expect(await db.client.run.count()).toBe(0);
    });

    it("starts nothing for a disabled pipeline or with the kill switch on", async () => {
      const { webhookId } = await hook("token");
      await db.client.userSetting.create({ data: { userId, paused: true } });
      expect(await triggers.webhook(call(webhookId, "{}", null))).toBeNull();
      await db.client.userSetting.update({ where: { userId }, data: { paused: false } });
      await db.client.pipeline.updateMany({ data: { enabled: false } });
      expect(await triggers.webhook(call(webhookId, "{}", null))).toBeNull();
      expect(await db.client.run.count()).toBe(0);
    });

    it("a body that isn't JSON arrives as its text", async () => {
      const { webhookId } = await hook("token");
      const runId = await triggers.webhook(call(webhookId, "ref=refs/heads/main", null));
      expect((await db.client.run.findUniqueOrThrow({ where: { runId: runId! } })).triggerData).toMatchObject({ body: "ref=refs/heads/main", event: "push" });
    });

    it("starts nothing once the pipeline isn't started by a webhook any more", async () => {
      const { webhookId } = await hook("token");
      await db.client.$executeRaw`UPDATE "PipelineVersions" SET definition = jsonb_set(definition, '{trigger}', '{"on":"recipe.broken"}')`;
      expect(await triggers.webhook(call(webhookId, "{}", null))).toBeNull();
      expect(await db.client.run.count()).toBe(0);
    });
  });

  describe("M12-T4: proposals on the Storm bot", () => {
    const buttonsOf = (call: { body: Record<string, unknown> }) =>
      (call.body.reply_markup as { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] }).inline_keyboard[0];

    it("tells a single proposal once, with Approve / Reject / Open bound to its payload", async () => {
      const one = "title: One reply\nsteps:\n  - id: reply\n    type: test.send\n    with: { to: ana@acme.test, body: Thanks }\n";
      const versionId = await createVersion(db.client, userId, one);
      // M74-T2d: a pipeline of an App is told with its App's title.
      const { appId } = await db.client.app.create({ data: { userId, name: "Mail", acronym: "mail" } });
      const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
      await db.client.pipeline.update({ where: { pipelineId }, data: { appId } });
      const runId = await runner.start(versionId, { trigger: "manual" });
      expect(await handlers.advance(runId)).toBe("WAITING_FOR_USER");
      expect(await handlers.advance(runId)).toBe("WAITING_FOR_USER");

      const messages = telegram.calls.filter((c) => c.method === "sendMessage");
      expect(messages).toHaveLength(1);
      const [proposal] = await db.client.proposal.findMany({ where: { runId } });
      expect(proposal.telegramMessageId).toBe(1);
      expect(messages[0].body.text).toContain("approve test.send?\nTarget: ana@acme.test");
      expect(messages[0].body.text).toContain("Mail · One reply");
      const buttons = buttonsOf(messages[0]);
      expect(buttons.map((b) => b.text)).toEqual(["Approve", "Reject", "Open"]);
      expect(buttons[0].callback_data).toMatch(new RegExp(`^a:${proposal.proposalId}:[0-9a-f]{16}$`));
      expect(buttons[2].url).toBe(`https://storm.test/proposals/${proposal.proposalId}`);
    });

    // M53-T3: a forEach's items at one step, one message: Approve all, bound to the batch's proposals
    it("tells a step's proposals once, as one batch with Approve all", async () => {
      const runId = await runner.start(await createVersion(db.client, userId, REPLY), { trigger: "manual" });
      expect(await handlers.advance(runId)).toBe("WAITING_FOR_USER");
      expect(await handlers.advance(runId)).toBe("WAITING_FOR_USER");

      const messages = telegram.calls.filter((c) => c.method === "sendMessage");
      expect(messages).toHaveLength(1);
      const proposals = await db.client.proposal.findMany({ where: { runId }, orderBy: { itemIndex: "asc" } });
      expect(proposals.map((p) => p.telegramMessageId)).toEqual([1, 1]);
      expect(messages[0].body.text).toContain("Replies: approve 2 × test.send?");
      expect(messages[0].body.text).toContain("#1 → ana@acme.test\n   to: ana@acme.test · body: Thanks for Senior .NET");
      const buttons = buttonsOf(messages[0]);
      expect(buttons.map((b) => b.text)).toEqual(["Approve all 2", "Open the inbox"]);
      expect(buttons[0].callback_data).toBe(`b:${runId}:${batchHash(proposals.map((p) => p.proposalId))}`);
    });

    it("an email says whom it goes from (the default account here), not the account's id", async () => {
      // Only its address is read here: the password stays sealed, never opened by the notifier.
      const { emailAccountId } = await db.client.emailAccount.create({
        data: {
          emailAccountId: randomUUID(),
          userId,
          address: "me@home.example",
          imapHost: "imap.example.com",
          imapPort: 993,
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          ciphertext: Buffer.from("sealed"),
          iv: Buffer.alloc(12),
          authTag: Buffer.alloc(16),
          wrappedDek: Buffer.alloc(40),
        },
      });
      try {
        const source =
          "title: Mail reply\nsteps:\n  - id: send\n    type: email.send\n    with: { to: ana@acme.test, subject: Hi, body: Hello }\n";
        const runId = await runner.start(await createVersion(db.client, userId, source), { trigger: "manual" });
        expect(await handlers.advance(runId)).toBe("WAITING_FOR_USER");
        const [message] = telegram.calls.filter((c) => c.method === "sendMessage");
        expect(message.body.text).toContain("approve email.send?\nTarget: ana@acme.test\n\nFrom: me@home.example\n");
      } finally {
        await db.client.emailAccount.delete({ where: { emailAccountId } });
      }
    });

    it("leaves Approve out when approvals on Telegram are off, and tells dry runs nothing", async () => {
      await db.client.userSetting.create({ data: { userId, telegramApprovals: false } });
      const runId = await runner.start(await createVersion(db.client, userId, REPLY), { trigger: "manual" });
      await handlers.advance(runId);
      const buttons = telegram.calls.map((c) => buttonsOf(c).map((b) => b.text));
      expect(buttons).toEqual([["Open the inbox"]]);

      telegram.calls = [];
      const dry = await runner.start(await createVersion(db.client, userId, REPLY), { trigger: "dry-run", dryRun: true });
      await handlers.advance(dry);
      expect(telegram.calls).toEqual([]);
    });
  });
});
