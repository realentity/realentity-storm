import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { definitionToSource, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp, inItsApp } from "./support/in-app";

const APP = (name = "Shelf") => `title: ${name}
types:
  book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
      title: { type: text }
`;

/** `app`: the App's acronym (M74-T2c1). */
const SAVER = (name = "Books in", app = "shelf") => `title: ${name}
app: ${app}
steps:
  - id: save
    type: data.save
    with:
      type: book
      items:
        - { isbn: "978-0", title: Dune }
`;

const PLAIN = (name: string) => `title: ${name}
steps:
  - id: note
    type: llm.generate
    with: { instruction: "Say hi" }
`;

// M39: references that survive a rename
describe("references", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const create = async (source: string) => (await agent.post("/api/pipelines").send(inApp(source)).expect(201)).body as PipelineDetailView;

  // M39-I3, M74-T2c1: a title may repeat now; its acronym is the pipeline's own.
  it("a saved pipeline's title may repeat: each has its own acronym", async () => {
    const first = await create(PLAIN("Morning"));
    const second = await create(PLAIN("Morning"));
    expect([first.current!.definition.acronym, second.current!.definition.acronym]).toEqual(["morning", "morning_2"]);
    const other = await create(PLAIN("Evening"));
    await agent.post(`/api/pipelines/${other.pipelineId}/versions`).send(inItsApp(other, PLAIN("Morning"))).expect(201);
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: other.pipelineId } })).acronym).toBe("evening");
  });

  // M39-T2
  it("what a definition names is kept by id when it is saved; a name with nothing behind it yet is a warning", async () => {
    const app = (await agent.post("/api/apps").send({ source: APP() }).expect(201)).body as { appId: string };
    const saver = await create(SAVER());
    const later = await create(
      `title: Later\napp: shelf\ntrigger: { on: flow.later }\nsteps:\n  - id: note\n    type: llm.generate\n    with: { instruction: "Say hi" }\n`,
    );
    const after = await create(`title: After
app: shelf
trigger: { on: run.finished, pipeline: books_in }
steps:
  - id: soon
    type: flow.later
    with: { pipeline: later, after: 1d }
`);
    const version = await db.client.pipelineVersion.findUniqueOrThrow({
      where: {
        pipelineVersionId: (await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: after.pipelineId } })).currentVersionId!,
      },
    });
    expect((version.definition as { refs: unknown }).refs).toEqual({
      appId: app.appId,
      pipelines: { books_in: saver.pipelineId, later: later.pipelineId },
    });

    // A pipeline it names that isn't saved yet: a warning, not a refusal (M72-T10: it starts none until one is chosen).
    const compiled = (
      await agent
        .post("/api/pipelines/compile")
        .send({
          source: `title: Waits\ntrigger: { on: run.finished, pipeline: not_yet }\nsteps:\n  - id: note\n    type: llm.generate\n    with: { instruction: "Say hi" }\n`,
        })
        .expect(200)
    ).body as { result: { ok: boolean; warnings: { message: string }[] } };
    expect(compiled.result.ok).toBe(true);
    expect(compiled.result.warnings.map((w) => w.message)).toContain(
      'There is no pipeline "not_yet" chosen: it starts none until one is',
    );

    // An App's buttons: the pipelines they run, by id, with its version.
    const withButton = APP().replace(
      "      title: { type: text }\n",
      "      title: { type: text }\npages:\n  - list: book\n    actions:\n      - { label: Fetch now, run: books_in }\n",
    );
    await agent.put(`/api/apps/${app.appId}`).send({ source: withButton }).expect(200);
    const appVersion = await db.client.appVersion.findFirstOrThrow({ where: { appId: app.appId }, orderBy: { version: "desc" } });
    expect(appVersion.refs).toEqual({ pipelines: { books_in: saver.pipelineId } });

    // M74-T2c2: a title is no reference.
    const titled = (await agent
      .post("/api/pipelines/compile")
      .send({ source: `title: Waits\ntrigger: { on: run.finished, pipeline: Books in }\nsteps:\n  - id: note\n    type: llm.generate\n    with: { instruction: "Say hi" }\n` })
      .expect(200)).body as { result: { ok: boolean; errors: { path: string; message: string }[] } };
    expect(titled.result).toMatchObject({ ok: false, errors: [{ path: "trigger.pipeline", message: expect.stringContaining("a pipeline's acronym") as unknown }] });
  });

  // M39-T3 (M39-I1's api part): an App renamed under its pipelines: allowed, they stay its own
  it("an App with pipelines can be renamed; they stay its own, listed under its new name", async () => {
    const app = (await agent.post("/api/apps").send({ source: APP() }).expect(201)).body as { appId: string };
    const saver = await create(SAVER());
    await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: APP("Library") })
      .expect(200);
    const detail = (await agent.get(`/api/apps/${app.appId}`).expect(200)).body as { name: string; pipelines: { pipelineId: string }[] };
    expect(detail.name).toBe("Library");
    expect(detail.pipelines.map((p) => p.pipelineId)).toEqual([saver.pipelineId]);
    // A change that breaks it is still refused, under the new name.
    const broken = await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: APP("Library").replace("book:", "volume:") })
      .expect(409);
    expect(JSON.stringify(broken.body)).toContain('\\"Library\\" has no type \\"book\\"');
  });

  // M39-T3 (M39-I2's api part): a button runs the pipeline its App's version was saved with, renamed since or not
  it("an App's button still starts its pipeline after the pipeline is renamed", async () => {
    const app = (await agent.post("/api/apps").send({ source: APP() }).expect(201)).body as { appId: string };
    const saver = await create(SAVER());
    const withButton = APP().replace(
      "      title: { type: text }\n",
      "      title: { type: text }\npages:\n  - list: book\n    actions:\n      - { label: Fetch now, run: books_in }\n",
    );
    await agent.put(`/api/apps/${app.appId}`).send({ source: withButton }).expect(200);
    await agent
      .post(`/api/pipelines/${saver.pipelineId}/versions`)
      .send(inItsApp(saver, SAVER("Books fetched")))
      .expect(201);
    const run = (await agent.post(`/api/apps/${app.appId}/actions/book/0`).send({}).expect(202)).body as { pipelineId: string };
    expect(run.pipelineId).toBe(saver.pipelineId);
  });

  // M39-T4, M74-T2c2: what is shown (the editor, the export, the App's YAML) is the text as written: a reference is an
  // acronym, which a new title doesn't change
  it("shows the text as written: a new title of the App or the pipeline changes nothing in what refers to them", async () => {
    const app = (await agent.post("/api/apps").send({ source: APP() }).expect(201)).body as { appId: string };
    const saver = await create(SAVER());
    const after = await create(
      `title: After\napp: shelf\ntrigger: { on: run.finished, pipeline: books_in }\nsteps:\n  - id: note\n    type: llm.generate\n    with: { instruction: "Say hi" }\n`,
    );
    const withButton = APP().replace(
      "      title: { type: text }\n",
      "      title: { type: text }\npages:\n  - list: book\n    actions:\n      - { label: Fetch now, run: books_in }\n",
    );
    await agent.put(`/api/apps/${app.appId}`).send({ source: withButton }).expect(200);
    await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: withButton.replace("title: Shelf", "title: Library") })
      .expect(200);
    await agent
      .post(`/api/pipelines/${saver.pipelineId}/versions`)
      .send(inItsApp(saver, SAVER("Books fetched")))
      .expect(201);

    const shown = (await agent.get(`/api/pipelines/${after.pipelineId}`).expect(200)).body as PipelineDetailView;
    expect(shown.current!.definition).toMatchObject({ app: "shelf", trigger: { on: "run.finished", pipeline: "books_in" } });
    const exported = (await agent.get(`/api/bundles/pipelines/${after.pipelineId}`).expect(200)).body as { text: string };
    expect(exported.text).toContain("app: shelf\n");
    expect(exported.text).toContain("pipeline: books_in");
    const appShown = (await agent.get(`/api/apps/${app.appId}`).expect(200)).body as { source: string };
    expect(appShown.source).toContain("run: books_in");

    // What the editor shows saves as it is, still bound to the same one.
    const source = definitionToSource(shown.current!.definition).replace("Say hi", "Say hello");
    await agent.post(`/api/pipelines/${after.pipelineId}/versions`).send(inItsApp(after, source)).expect(201);
    const p = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: after.pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: p.currentVersionId! } });
    expect((version.definition as { refs: { pipelines: unknown } }).refs.pipelines).toEqual({ books_in: saver.pipelineId });
  });

  // M39-T5 replaced (M74-T2c2): a new title has nothing that follows it, so the editors say nothing of it
  it("a new title in the editors says nothing of what refers to it: that is by acronym", async () => {
    const app = (await agent.post("/api/apps").send({ source: APP() }).expect(201)).body as { appId: string };
    const saver = await create(SAVER());
    const compiled = (await agent.post("/api/pipelines/compile").send({ source: SAVER("Books fetched"), pipelineId: saver.pipelineId }).expect(200)).body as {
      renamed?: unknown;
      diff?: unknown;
    };
    expect(compiled.renamed).toBeUndefined();
    expect(compiled.diff).toBeDefined();
    const checked = (await agent.post("/api/apps/check").send({ source: APP("Library"), appId: app.appId }).expect(201)).body as { renamed?: unknown };
    expect(checked.renamed).toBeUndefined();
  });
});
