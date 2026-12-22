import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { RunControls } from "../src/runner/run-controls";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { DedupeStep, SaveStep } from "../src/steps/data-steps";
import { catalog, Counting, createVersion, JOBS } from "./support/test-steps";
import { appWithTypes, keepTypes, readRows } from "./support/type-ids";

const APP = `title: Posts
acronym: posts
types:
  post:
    key: title
    fields:
      title: { type: text, required: true }
      recruiter: { type: text }
`;

/** The new items (not saved yet), a slow step, then saved, then a send for each, asked first. */
const PIPELINE = `
title: Announce
app: posts
policy: { allowedRecipients: [ana@acme.test, bob@other.test] }
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: fresh
    type: data.dedupe
    with: { from: "{{search.items}}", key: title, againstType: post }
  - id: draft
    type: test.note
    with: { text: "drafts" }
  - id: save
    type: data.save
    with: { items: "{{fresh.items}}", type: post }
  - id: send
    type: test.send
    forEach: "{{fresh.items}}"
    with: { to: "{{item.recruiter}}", body: "{{item.title}}" }
`;

// M73-T4: two runs of one pipeline at once (a schedule firing while the last run works, Run pressed meanwhile)
describe("two runs of one pipeline at once", () => {
  let db: PrismaConnection;
  let userId: string;
  let version: string;
  let runner: PipelineRunner;
  /** Lets the run held in its draft step go on. */
  let release: () => void;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    const app = await appWithTypes(db.client, userId, APP);
    version = await createVersion(db.client, userId, PIPELINE, undefined, { app });
    // The first draft waits until released: its run is at work meanwhile, past its dedupe, before its save.
    const held = new Promise<void>((done) => (release = done));
    let first = true;
    const draft = new Counting("test.note", async (input) => {
      if (first) {
        first = false;
        await held;
      }
      return { text: input.text };
    });
    const executors = new ExecutorRegistry([
      new Counting("test.search", () => ({ items: JOBS })),
      new DedupeStep(db.client),
      new SaveStep(db.client),
      draft,
      new Counting("test.send", () => ({ messageId: "m-1" })),
    ]);
    runner = new PipelineRunner(db.client, catalog, executors, new RunControls(db.client));
  });

  afterEach(async () => {
    release();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.dataEntity.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  /** Until the run is at work in its draft step. */
  async function atWork(runId: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (await db.client.step.count({ where: { runId, stepKey: "draft", status: "RUNNING" } })) return;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error("the run never got to its draft");
  }

  const proposals = async () =>
    (
      await db.client.proposal.findMany({
        orderBy: [{ dateCreated: "asc" }, { itemIndex: "asc" }],
        select: { runId: true, originalPayload: true },
      })
    ).map((p) => [p.runId, (p.originalPayload as { to: string }).to]);

  it("one fired while the other works waits, then goes on: it finds the items saved, and nothing is proposed twice", async () => {
    const first = await runner.start(version, { trigger: "manual" });
    const working = runner.advance(first);
    await atWork(first);

    const second = await runner.start(version, { trigger: "schedule" });
    const before = Date.now();
    expect(await runner.advance(second)).toBe("QUEUED");
    const held = await db.client.run.findUniqueOrThrow({ where: { runId: second } });
    // Sent again for a few seconds later (job-handlers.ts), at random.
    expect(held.resumeAt!.getTime() - before).toBeGreaterThanOrEqual(5_000);
    expect(held.resumeAt!.getTime() - before).toBeLessThanOrEqual(10_000 + 1_000);
    expect(await db.client.step.count({ where: { runId: second } })).toBe(0);

    release();
    // The first waits at its gates: no longer at work, it holds nothing back.
    expect(await working).toBe("WAITING_FOR_USER");
    expect(await runner.advance(second)).toBe("DONE");
    expect(await proposals()).toEqual([
      [first, "ana@acme.test"],
      [first, "bob@other.test"],
    ]);
    expect(await db.client.step.findFirstOrThrow({ where: { runId: second, stepKey: "fresh" } })).toMatchObject({
      output: { items: [], duplicates: 2 },
    });
    expect(await db.client.dataEntity.count()).toBe(2);
  });

  // M73-T5: claimed at the same moment, each sees the other at work: they didn't keep meeting, 5 to 10 s apart each time.
  it("two claimed at the same moment: the older tries again in a second and goes on, the younger waits longer", async () => {
    const older = await runner.start(version, { trigger: "manual" });
    const younger = await runner.start(version, { trigger: "schedule" });
    // The younger claimed, not yet past its look at the others: the older meets it at work.
    await db.client.run.update({ where: { runId: younger }, data: { status: "RUNNING" } });
    const before = Date.now();
    expect(await runner.advance(older)).toBe("QUEUED");
    const soon = await db.client.run.findUniqueOrThrow({ where: { runId: older } });
    expect(soon.resumeAt!.getTime() - before).toBeGreaterThanOrEqual(1_000);
    expect(soon.resumeAt!.getTime() - before).toBeLessThan(2_000);
    // And it meets the older at work: it waits 5 to 10 s.
    await db.client.run.update({ where: { runId: older }, data: { status: "RUNNING" } });
    await db.client.run.update({ where: { runId: younger }, data: { status: "QUEUED" } });
    expect(await runner.advance(younger)).toBe("QUEUED");
    const later = await db.client.run.findUniqueOrThrow({ where: { runId: younger } });
    expect(later.resumeAt!.getTime() - before).toBeGreaterThanOrEqual(5_000);

    // A second later the older finds the younger waiting, and goes on.
    await db.client.run.update({ where: { runId: older }, data: { status: "QUEUED" } });
    release();
    expect(await runner.advance(older)).toBe("WAITING_FOR_USER");
    expect(await db.client.step.count({ where: { runId: younger } })).toBe(0);
  });

  it("a dry run neither waits for one at work nor holds one back", async () => {
    const first = await runner.start(version, { trigger: "manual" });
    const working = runner.advance(first);
    await atWork(first);
    const dry = await runner.start(version, { trigger: "manual", dryRun: true });
    expect(await runner.advance(dry)).toBe("DONE");
    release();
    expect(await working).toBe("WAITING_FOR_USER");
  });

  it("a real run isn't held back by a dry run at work", async () => {
    const dry = await runner.start(version, { trigger: "manual", dryRun: true });
    const working = runner.advance(dry);
    await atWork(dry);
    const real = await runner.start(version, { trigger: "manual" });
    // Its own draft is the second: it isn't held.
    expect(await runner.advance(real)).toBe("WAITING_FOR_USER");
    release();
    expect(await working).toBe("DONE");
  });
});

/** A send for each item, asked first, then the items saved. */
const SEND_THEN_SAVE = `
title: Reply
app: posts
policy: { allowedRecipients: [ana@acme.test, bob@other.test] }
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: send
    type: test.send
    forEach: "{{search.items}}"
    with: { to: "{{item.recruiter}}", body: "{{item.title}}" }
  - id: save
    type: data.save
    with: { items: "{{search.items}}", type: post }
`;

// M73-T4: the App saved while its pipeline waits at a gate: the run goes by its pipeline's version, its data by the App's
describe("an App saved while its pipeline waits at a gate", () => {
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let send: Counting;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(() => {
    send = new Counting("test.send", () => ({ messageId: "m-1" }));
    const executors = new ExecutorRegistry([new Counting("test.search", () => ({ items: JOBS })), new SaveStep(db.client), send]);
    runner = new PipelineRunner(db.client, catalog, executors, new RunControls(db.client));
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.dataEntity.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A run of the pipeline waiting at its gates. */
  async function waiting(): Promise<string> {
    const app = await appWithTypes(db.client, userId, APP);
    appId = (await db.client.app.findFirstOrThrow({ where: { userId, acronym: "posts" } })).appId;
    const runId = await runner.start(await createVersion(db.client, userId, SEND_THEN_SAVE, undefined, { app }), { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    return runId;
  }

  /** The App saved again, as the api's save keeps it (its types, fields and states). */
  async function saveApp(source: string): Promise<void> {
    const { currentVersionId } = await db.client.app.findUniqueOrThrow({ where: { appId } });
    const { version } = await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: currentVersionId! } });
    const next = await db.client.appVersion.create({ data: { appId, version: version + 1, definition: {}, source } });
    await db.client.app.update({ where: { appId }, data: { currentVersionId: next.appVersionId } });
    await keepTypes(db.client, appId);
  }

  async function approveAll(runId: string): Promise<void> {
    for (const proposal of await db.client.proposal.findMany({ where: { runId } })) {
      const payload = proposal.originalPayload as Prisma.InputJsonValue;
      await db.client.proposal.update({
        where: { proposalId: proposal.proposalId },
        data: { status: "APPROVED", finalPayload: payload, payloadHash: payloadHash(payload) },
      });
    }
  }

  it("a field added: the sends go out as approved, and the items are saved into the App as it is now", async () => {
    const runId = await waiting();
    await saveApp(APP.replace("      recruiter: { type: text }\n", "      recruiter: { type: text }\n      notes: { type: text }\n"));
    await approveAll(runId);
    expect(await runner.advance(runId)).toBe("DONE");
    expect(send.calls.map((c) => c.to)).toEqual(["ana@acme.test", "bob@other.test"]);
    expect((await readRows(db.client, { where: { appId }, orderBy: { key: "asc" } })).map((e) => e.key)).toEqual([
      "Lead .NET",
      "Senior .NET",
    ]);
  });

  it("its type renamed: the sends go out as approved; the save after them fails, naming it, the proposals done", async () => {
    const runId = await waiting();
    await saveApp(APP.replace("  post:\n", "  note:\n"));
    await approveAll(runId);
    expect(await runner.advance(runId)).toBe("FAILED");
    expect(send.calls).toHaveLength(2);
    expect(await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "save" } })).toMatchObject({
      status: "FAILED",
      error: expect.stringContaining('has no type "post"') as unknown,
    });
    // Nothing that may have gone out failed: the proposals are done, none expired.
    expect((await db.client.proposal.findMany({ where: { runId } })).map((p) => p.status)).toEqual(["DONE", "DONE"]);
    expect(await db.client.dataEntity.count()).toBe(0);
  });
});
