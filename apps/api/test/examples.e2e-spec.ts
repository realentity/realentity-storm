import { exampleFiles } from "@realentity/storm-shared/example-files";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  definitionToSource,
  readExamples,
  type BundleCheckView,
  type ChecklistView,
  type CompiledDefinition,
  type SetupView,
} from "@realentity/storm-shared";
import { join } from "node:path";
import type request from "supertest";
import { TestEnvironment } from "@realentity/storm-testing";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const EXAMPLES = readExamples(exampleFiles());

// M40-I1: every example installs into an empty account and compiles; installed twice, there are two
describe("examples", () => {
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

  for (const example of EXAMPLES) {
    it(`${example.id}: installs into an empty account, its pipelines compiling against its App`, async () => {
      const check = (
        await agent
          .post("/api/bundles/check")
          .send({ text: example.text })
          .expect(201)
      ).body as BundleCheckView;
      expect({ ok: check.ok, errors: check.errors, items: check.items.flatMap((i) => i.errors) }).toEqual({
        ok: true,
        errors: [],
        items: [],
      });
      expect(new Set(check.items.map((i) => i.action))).toEqual(new Set(["create"]));
      // And installed: what its pipelines name outside the file and isn't there yet (M74-T6b2: Tenders' company_profile
      // document, uploaded after) doesn't stop it.
      await agent.post("/api/bundles").send({ text: example.text }).expect(201);
    });
  }

  // M40-T2, T3: what is set up; an installed example's checklist, ticked as it is done
  it("an installed example's checklist: its needs, then its pipelines tried and switched on", async () => {
    const setup = (await agent.get("/api/examples/setup").expect(200)).body as SetupView;
    expect(setup).toMatchObject({ googleCalendar: false, credentials: [], recipes: [] });

    const prices = EXAMPLES.find((e) => e.id === "prices")!;
    await agent
      .post("/api/bundles")
      .send({ text: prices.text, example: { id: prices.id, needs: prices.needs } })
      .expect(201);
    const app = await db.client.app.findFirstOrThrow({ where: { name: "Prices" } });
    const pipeline = await db.client.pipeline.findFirstOrThrow({ where: { acronym: "prices" } });
    const checklist = async () => (await agent.get(`/api/examples/apps/${app.appId}/checklist`).expect(200)).body as ChecklistView;

    const first = await checklist();
    expect(first.example).toBe("prices");
    expect(first.items.map((i) => [i.label, i.done])).toEqual([
      ["The products to watch, added on its page", false],
      ["The shops that sell them, a page each, added on its page", false],
      ["Telegram, to tell you about drops", setup.telegram],
      ["The LLM, to read a shop's page that has no product data", setup.llm],
      ['Try "Check prices": a dry run, which sends and saves nothing', false],
      ['Switch "Check prices" on', false],
    ]);
    expect(first.items[0].link).toBe(`/a/${app.appId}/product`);
    expect(first.done).toBe(false);

    const saved = (await agent.get(`/api/pipelines/${pipeline.pipelineId}`).expect(200)).body as {
      current: { definition: CompiledDefinition };
    };
    const source = definitionToSource(saved.current.definition);
    await agent.post("/api/pipelines/dry-run").send({ source, pipelineId: pipeline.pipelineId }).expect(202);
    await agent.patch(`/api/pipelines/${pipeline.pipelineId}`).send({ enabled: true }).expect(200);
    const after = await checklist();
    expect(after.items.slice(4).map((i) => i.done)).toEqual([true, true]);

    // M67-T7: an App not installed from an example (made in the chat or by hand): what its pipelines' steps need.
    const other = (
      await agent
        .post("/api/apps")
        .send({ source: "title: Plain\ntypes:\n  item:\n    key: name\n    fields:\n      name: { type: text, required: true }\n" })
        .expect(201)
    ).body as { appId: string };
    expect((await agent.get(`/api/examples/apps/${other.appId}/checklist`).expect(200)).body).toEqual({ example: null, items: [], done: true });
    const news = ["title: Plain · News", "app: plain", "trigger: manual", "steps:", "  - { id: tell, type: notify.telegram, with: { text: Hi } }"].join("\n");
    const created = (await agent.post("/api/pipelines").send(inApp(news)).expect(201)).body as { pipelineId: string };
    expect(((await agent.get(`/api/examples/apps/${other.appId}/checklist`).expect(200)).body as ChecklistView).items).toEqual([
      { label: 'Telegram, for "News"', done: setup.telegram, link: null, note: "Set on the server (.env)" },
      { label: 'Try "Plain · News": a dry run, which sends and saves nothing', done: false, link: `/pipelines/${created.pipelineId}` },
    ]);
  });

  it("installed twice: a second App under a free title, its pipelines under theirs (M74-T2c3) and free acronyms", async () => {
    const [starter] = EXAMPLES;
    await agent
      .post("/api/bundles")
      .send({ text: starter.text })
      .expect(201);
    const again = { text: starter.text, mode: "copy" };
    const check = (await agent.post("/api/bundles/check").send(again).expect(201)).body as BundleCheckView;
    expect(check.ok).toBe(true);
    expect(check.items.map((i) => [i.name, i.action])).toEqual([
      ["Releases to read 2", "create"],
      ["Read feeds", "create"],
    ]);
    await agent.post("/api/bundles").send(again).expect(201);
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(2);
    expect(await db.client.pipeline.count()).toBe(2);
  });
});

// A mail password that is there but refused (Gmail no longer takes it) isn't set up: the gallery and checklist say why
describe("examples: a refused mail password", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    db = createPrismaConnection();
    api = await createTestApp();
    agent = await api.signedIn();
  });

  afterAll(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.emailAccount.deleteMany();
    await db.close();
    await api.close();
  });

  it("is set up until the last mail read fails, and again once one works", async () => {
    const setup = async () => (await agent.get("/api/examples/setup").expect(200)).body as SetupView;
    // M50-T7: no email account yet: not set up.
    expect(await setup()).toMatchObject({ email: false, emailProblem: null });
    await agent
      .post("/api/email-accounts")
      .send({ address: "me@example.com", imapHost: "imap.example.com", smtpHost: "smtp.example.com", password: "app-password" })
      .expect(201);
    expect(await setup()).toMatchObject({ email: true, emailProblem: null });

    const { userId } = await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } });
    const source = ["title: Mail", "steps:", "  - { id: tell, type: notify.telegram, with: { text: hi } }"].join("\n");
    const pipeline = (await agent.post("/api/pipelines").send(inApp(source)).expect(201)).body as { current: { pipelineVersionId: string } };
    const read = async (status: "DONE" | "FAILED", at: string) => {
      const run = await db.client.run.create({
        data: { userId, pipelineVersionId: pipeline.current.pipelineVersionId, status, trigger: "schedule" },
      });
      await db.client.step.create({
        data: {
          runId: run.runId,
          stepKey: "fetch",
          type: "email.fetch",
          status,
          finishedAt: new Date(at),
          ...(status === "FAILED" ? { error: "IMAP: Command failed (Invalid credentials (Failure))" } : {}),
        },
      });
    };
    await read("DONE", "2026-11-05T09:00:00Z");
    await read("FAILED", "2026-11-05T09:15:00Z");
    expect(await setup()).toMatchObject({ email: false, emailProblem: "IMAP: Command failed (Invalid credentials (Failure))" });

    await read("DONE", "2026-11-08T10:00:00Z");
    expect(await setup()).toMatchObject({ email: true, emailProblem: null });
  });
});
