import { AppPartIds, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { appAcronym, AppDefinitionSchema, type HeldTypeIds } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { catalog, createVersion } from "./support/test-steps";
import { heldTypes, keepTypes, readRow, updateRow } from "./support/type-ids";

const APPLICATIONS = AppDefinitionSchema.parse({
  title: "Applications",
  types: {
    job: {
      key: "url",
      stages: {
        field: "status",
        initial: "new",
        states: ["new", "applied", "interview", "rejected"],
        moves: [
          { from: "new", to: ["applied"] },
          { from: ["new", "applied"], to: ["interview", "rejected"], by: ["me", "pipeline"] },
          { from: "interview", to: ["rejected"], by: ["me", "pipeline"] },
        ],
      },
      fields: { url: { type: "url", required: true }, title: { type: "text" } },
    },
    company: { mine: true, key: "name", fields: { name: { type: "text", required: true } } },
  },
});

type Saved = {
  added: Record<string, unknown>[];
  changed: { key: string; before: Record<string, unknown>; after: Record<string, unknown> }[];
  invalid: { key: string | null; problems: string[] }[];
};

// M32-I1 (the pipeline's half): stages moved by data.save, forward only, as the moves allow
describe("M32: stages", () => {
  let db: PrismaConnection;
  let userId: string;
  let emitted: Record<string, unknown>[];

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    emitted = [];
    const app = await db.client.app.create({ data: { userId, name: APPLICATIONS.title, acronym: appAcronym(APPLICATIONS) } });
    const version = await db.client.appVersion.create({
      data: { appId: app.appId, version: 1, definition: APPLICATIONS as never, source: JSON.stringify(APPLICATIONS) },
    });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const context: StepContext = {
    runId: "00000000-0000-4000-8000-000000000001",
    userId: "",
    pipelineId: "00000000-0000-4000-8000-000000000002",
    stepId: "s",
    stepKey: "k",
    itemIndex: null,
    dryRun: false,
    app: "applications",
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    emit: (_event, data) => {
      emitted.push(data);
      return Promise.resolve();
    },
  };
  const save = (items: Record<string, unknown>[], type = "job", stage?: string) =>
    new SaveStep(db.client).execute(catalog.get("data.save")!.input.parse({ items, type, stage }), { ...context, userId }) as Promise<Saved>;
  const job = (status?: string) => ({ url: "https://jobs.test/1", title: "Dev", ...(status ? { status } : {}) });
  const entity = () => readRow(db.client, { where: { key: "https://jobs.test/1" } });

  // M74-T5c: a pipeline's version holds the App's types it names by id, with all their fields' and states' ids: its step
  // stops at one removed and made again since it was saved; a part added since, or one gone, is taken as it is now.
  describe("a version's types by id", () => {
    let appId: string;
    let n: number;
    // As written: the parsed one has its stage's field among its fields.
    const { status: _status, ...fields } = APPLICATIONS.types.job.fields;
    const JOB = { ...APPLICATIONS.types.job, fields };
    const company = APPLICATIONS.types.company;
    const version = async (types: Record<string, unknown>) => {
      const definition = AppDefinitionSchema.parse({ ...APPLICATIONS, types });
      const v = await db.client.appVersion.create({ data: { appId, version: ++n, definition: definition as never, source: JSON.stringify(definition) } });
      await db.client.app.update({ where: { appId }, data: { currentVersionId: v.appVersionId } });
      await keepTypes(db.client, appId);
    };
    const as = (typeIds: Record<string, HeldTypeIds>) => ({ ...context, userId, typeIds });
    const saveAs = (typeIds: Record<string, HeldTypeIds>, items: Record<string, unknown>[] = [job()]) =>
      new SaveStep(db.client).execute(catalog.get("data.save")!.input.parse({ items, type: "job" }), as(typeIds)) as Promise<Saved>;
    const readAs = (typeIds: Record<string, HeldTypeIds>) =>
      new ReadStep(db.client).execute(catalog.get("data.read")!.input.parse({ type: "job" }), as(typeIds)) as Promise<{ count: number }>;
    const remade = (which: string) => `${which} was removed and made again after this version of the pipeline was saved: save the pipeline again`;

    beforeEach(async () => {
      appId = (await db.client.app.findFirstOrThrow({ where: { userId } })).appId;
      n = 1;
    });

    it("AppPartIds: a field or state is taken only while its type is the version's; a part held but gone, as it is now", () => {
      const kept = [{ id: "type-2", acronym: "job", fields: [{ id: "f-url", acronym: "url" }], states: [{ id: "s-new", acronym: "new" }] }];
      const remadeType = new AppPartIds("app", kept, { job: { id: "type-1", fields: { url: "f-url" }, states: { new: "s-new" } } });
      expect(() => remadeType.tryField("job", "url")).toThrow(remade('the type "job"'));
      expect(() => remadeType.tryState("job", "new")).toThrow(remade('the type "job"'));
      const gone = new AppPartIds("app", kept, { job: { id: "type-2", fields: { url: "f-url", note: "f-note" }, states: { new: "s-new", old: "s-old" } } });
      expect(gone.tryField("job", "url")).toEqual({ typeId: "type-2", fieldId: "f-url" });
      expect(gone.tryState("job", "new")).toBe("s-new");
      expect(gone.tryField("job", "note")).toBeNull();
    });

    it("a field or state made again stops it; one added since, or gone, is taken as it is", async () => {
      const saved = await heldTypes(db.client, appId, ["job"]);
      // title gone, note added: taken as they are now.
      await version({ job: { ...JOB, fields: { url: JOB.fields.url, note: { type: "text" } } }, company });
      expect((await saveAs(saved, [{ url: "https://jobs.test/1", note: "n" }])).added).toEqual([{ url: "https://jobs.test/1", note: "n", status: "new" }]);
      expect((await readAs(saved)).count).toBe(1);
      // title back: another field, with another id.
      await version({ job: JOB, company });
      await expect(saveAs(saved)).rejects.toThrow(remade('the field "title" of job'));
      await expect(readAs(saved)).rejects.toThrow(remade('the field "title" of job'));
      // Saved again, the version holds the ones there are now.
      const again = await heldTypes(db.client, appId, ["job"]);
      expect((await readAs(again)).count).toBe(1);

      // A state removed and made again: the same.
      const moves = [{ from: "new", to: ["applied"] }, { from: ["new", "applied"], to: ["interview"], by: ["me", "pipeline"] }];
      await version({ job: { ...JOB, stages: { ...JOB.stages, states: ["new", "applied", "interview"], moves } }, company });
      expect((await readAs(again)).count).toBe(1);
      await version({ job: JOB, company });
      await expect(readAs(again)).rejects.toThrow(remade('the state "rejected" of job'));
      // Another type's parts are not this version's.
      await expect(readAs({ company: (await heldTypes(db.client, appId, ["company"])).company })).resolves.toMatchObject({ count: 1 });
    });

    it("a run stops at a step whose type was removed and made again since its version was saved", async () => {
      const runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([new ReadStep(db.client)]));
      const source = `title: Read jobs
app: applications
trigger: manual
steps:
  - id: jobs
    type: data.read
    with: { type: job }
`;
      const versionId = await createVersion(db.client, userId, source, undefined, { app: APPLICATIONS });
      const run = async () => {
        const runId = await runner.start(versionId, { trigger: "manual" });
        return { status: await runner.advance(runId), steps: await db.client.step.findMany({ where: { runId }, select: { error: true } }) };
      };
      expect((await run()).status).toBe("DONE");
      await version({ company });
      await version({ job: JOB, company });
      const failed = await run();
      expect(failed.status).toBe("FAILED");
      expect(failed.steps.map((s) => s.error)).toEqual([expect.stringContaining(remade('the type "job"'))]);
    });
  });

  // M72-T7e: they stay on the item, for when the stage is there again.
  it("data.read gives the dates of the type's stages only, not those of one it had before", async () => {
    await save([job()]);
    const { dataEntityId, stageDates } = await entity();
    const stored = { ...(stageDates as object), gone: "2026-01-01T00:00:00.000Z" };
    await updateRow(db.client, { where: { dataEntityId }, data: { stageDates: stored } });
    const read = (await new ReadStep(db.client).execute(catalog.get("data.read")!.input.parse({ type: "job", stageDates: true }), { ...context, userId })) as {
      items: Record<string, unknown>[];
    };
    expect(read.items.map((item) => item["@stages"])).toEqual([stageDates]);
    expect((await entity()).stageDates).toEqual(stored);
  });

  it("starts at the initial stage, moves forward as a pipeline may, and never back", async () => {
    const first = await save([job()]);
    expect(first.added).toEqual([{ ...job(), status: "new" }]);
    expect(emitted[0]).toMatchObject({ stage: { from: null, to: "new" } });
    expect((await entity()).stageDates).toEqual({ new: expect.any(String) as unknown });

    // new → applied is the user's to make, not a pipeline's: said, and the rest saved.
    const applied = await save([{ ...job("applied"), title: "Developer" }]);
    expect(applied.invalid).toEqual([{ key: "https://jobs.test/1", saved: true, problems: ["status can't move from new to applied"] }]);
    expect(applied.changed).toEqual([expect.objectContaining({ before: { title: "Dev" }, after: { title: "Developer" } })]);
    expect((await entity()).stage).toBe("new");

    emitted = [];
    const interview = await save([{ ...job("interview"), title: "Developer" }]);
    expect(interview.changed).toEqual([expect.objectContaining({ before: { status: "new" }, after: { status: "interview" } })]);
    expect(emitted).toEqual([expect.objectContaining({ changed: ["status"], stage: { from: "new", to: "interview" } })]);

    // An email re-read: back to applied isn't a move a pipeline may make.
    expect((await save([{ ...job("applied"), title: "Developer" }])).invalid[0]?.problems).toEqual([
      "status can't move from interview to applied",
    ]);
    const saved = await entity();
    expect([saved.stage, Object.keys(saved.stageDates as object).sort()]).toEqual(["interview", ["interview", "new"]]);
    expect(saved.value).toEqual({ url: "https://jobs.test/1", title: "Developer" });

    const read = (await new ReadStep(db.client).execute(
      catalog.get("data.read")!.input.parse({ type: "job", where: [{ field: "status", op: "eq", value: "interview" }] }),
      {
        ...context,
        userId,
      },
    )) as { items: Record<string, unknown>[] };
    expect(read.items).toEqual([{ ...job("interview"), title: "Developer" }]);
  });

  // M73-T3: a subscription whose first email says it is a trial starts as one
  it("a new item starts at the state it gives, with no move needed; one that isn't a state, at the initial one, said", async () => {
    const first = await save([job("interview")]);
    expect(first.added).toEqual([job("interview")]);
    expect(first.invalid).toEqual([]);
    expect(emitted[0]).toMatchObject({ stage: { from: null, to: "interview" } });
    expect((await entity()).stageDates).toEqual({ interview: expect.any(String) as unknown });

    await db.client.dataEntity.deleteMany();
    emitted = [];
    const unknown = await save([job("hired")]);
    expect(unknown.added).toEqual([job("new")]);
    expect(unknown.invalid).toEqual([{ key: "https://jobs.test/1", saved: true, problems: ["status isn't one of new, applied, interview, rejected"] }]);
    expect(emitted[0]).toMatchObject({ stage: { from: null, to: "new" } });

    // data.save's stage: for every item, the same: a state it isn't, never.
    await db.client.dataEntity.deleteMany();
    expect((await save([job()], "job", "hired")).invalid).toEqual([{ key: "https://jobs.test/1", saved: true, problems: ["status can't move from new to hired"] }]);
    expect((await entity()).stage).toBe("new");
    await db.client.dataEntity.deleteMany();
    expect((await save([job()], "job", "rejected")).added).toEqual([job("rejected")]);
  });

  it("refuses to write a type of mine", async () => {
    await expect(save([{ name: "Acme" }], "company")).rejects.toThrow("company is a type of mine: pipelines read it, only the user writes it");
  });
});
