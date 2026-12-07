import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  type BuilderChatView,
  type CredentialView,
  type EmailAccountView,
  type GoogleStatusView,
  type LearningView,
  type PipelineDetailView,
  type ProposalView,
  type RunDetailView,
  type RunSummaryView,
  type ScheduledStartView,
} from "@realentity/storm-shared";
import { defaultCatalog, type StepDefinition } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { type TakeoverListItem } from "../src/live/live.service";
import { TELEGRAM_FETCH } from "../src/telegram/telegram-notices";
import { ScriptedChat } from "./support/scripted-chat";
import { createTestApp, withTelegram, type TestApp } from "./support/test-app";

const TEST_STEPS: StepDefinition[] = [
  {
    type: "test.send",
    description: "sends a message",
    sideEffect: true,
    saasSafe: true,
    targets: { to: "recipient" },
    input: z.object({ to: z.string(), body: z.string() }),
    output: z.object({ messageId: z.string() }),
  },
];

const APP = "title: Mail\nacronym: mail\ntypes:\n  note:\n    key: id\n    fields:\n      id: { type: text }\n";
const PIPELINE = (title: string, acronym: string) =>
  `title: ${title}\nacronym: ${acronym}\napp: mail\nsteps:\n  - id: reply\n    type: test.send\n    with: { to: "ana@acme.test", body: "Thanks" }\n`;
const SHOWN = "Mail · Answers";

const ME = 4343;
const SECRET = "t".repeat(40);
const ENV = { APP_ORIGIN: "https://storm.test" };
const BOT = { botToken: `654321:${"b".repeat(35)}`, chatId: String(ME), webhookSecret: SECRET };

interface Call {
  method: string;
  body: Record<string, unknown>;
}

// M74-T2d: a pipeline of an App is shown outside it under both titles, "<App> · <pipeline>", wherever people see it
describe("a pipeline shown with its App's title (M74-T2d)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;
  let calls: Call[] = [];
  let updates = 0;
  let pipeline: PipelineDetailView;

  async function clean(): Promise<void> {
    await db.client.builderChat.deleteMany();
    await db.client.run.deleteMany();
    await db.client.binding.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.credential.deleteMany();
    await db.client.emailAccount.deleteMany();
    await db.client.googleAccount.deleteMany();
  }

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    const fakeFetch: typeof fetch = (input, init) => {
      calls.push({ method: (input as string).split("/").pop()!, body: JSON.parse(init?.body as string) as Record<string, unknown> });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 500 + calls.length } })));
    };
    api = await createTestApp({
      catalog: defaultCatalog().with(...TEST_STEPS),
      overrides: [{ provide: TELEGRAM_FETCH, useValue: fakeFetch }],
      builderLlm: new ScriptedChat(),
    });
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    await withTelegram(api, BOT);
    await clean();
    await agent.post("/api/apps").send({ source: APP }).expect(201);
    pipeline = (await agent.post("/api/pipelines").send({ source: PIPELINE("Answers", "answers") }).expect(201)).body as PipelineDetailView;
  });

  beforeEach(() => {
    calls = [];
  });

  afterAll(async () => {
    await clean();
    for (const key of Object.keys(ENV)) delete process.env[key];
    await withTelegram(api, null);
    await db.close();
    await api.close();
  });

  const sent = () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
  const edited = () => calls.filter((c) => c.method === "editMessageText").map((c) => c.body.text);
  const telegram = (text: string) =>
    request(api.http)
      .post("/api/hooks/telegram")
      .set("x-telegram-bot-api-secret-token", SECRET)
      .send({
        update_id: ++updates,
        message: { message_id: updates, from: { id: ME }, chat: { id: ME, type: "private" }, date: Math.floor(Date.now() / 1000), text },
      })
      .expect(200);

  /** A run of the pipeline waiting at its gate, with `items` proposals, told in one Telegram message. */
  async function waiting(items = 1): Promise<{ runId: string; proposalIds: string[] }> {
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
    });
    const gate = await db.client.step.create({
      data: { runId: run.runId, stepKey: "replyGate", type: "gate.act", status: "WAITING", startedAt: new Date() },
    });
    const proposalIds: string[] = [];
    for (let i = 0; i < items; i++) {
      const proposal = await db.client.proposal.create({
        data: {
          userId,
          runId: run.runId,
          stepId: gate.stepId,
          stepKey: "reply",
          itemIndex: items > 1 ? i : null,
          status: "PENDING_REVIEW",
          target: "ana@acme.test",
          targets: [{ field: "to", kind: "recipient", value: "ana@acme.test", basis: "static", isNew: false }],
          originalPayload: { to: "ana@acme.test", body: "Thanks" },
          telegramMessageId: 77 + updates++,
        },
      });
      proposalIds.push(proposal.proposalId);
    }
    if (items > 1) await db.client.proposal.updateMany({ where: { runId: run.runId }, data: { telegramMessageId: 9000 + updates } });
    return { runId: run.runId, proposalIds };
  }

  it("in the runs, a run, a proposal, the live view, scheduled starts and learning", async () => {
    const { runId, proposalIds } = await waiting();
    const runs = (await agent.get("/api/runs").expect(200)).body as RunSummaryView[];
    expect(runs.find((r) => r.runId === runId)?.pipelineName).toBe(SHOWN);
    expect(((await agent.get(`/api/runs/${runId}`).expect(200)).body as RunDetailView).pipelineName).toBe(SHOWN);
    expect(((await agent.get(`/api/proposals/${proposalIds[0]}`).expect(200)).body as ProposalView).pipelineName).toBe(SHOWN);

    await db.client.takeover.create({ data: { runId, status: "OPEN", reason: "CAPTCHA" } });
    const takeovers = (await agent.get("/api/takeovers").expect(200)).body as TakeoverListItem[];
    expect(takeovers.map((t) => t.pipelineName)).toEqual([SHOWN]);

    await db.client.scheduledStart.create({ data: { userId, pipelineId: pipeline.pipelineId, data: {}, fireAt: new Date(Date.now() + 86_400_000) } });
    const starts = (await agent.get("/api/scheduled-starts").expect(200)).body as ScheduledStartView[];
    expect(starts.map((s) => s.pipeline)).toEqual([SHOWN]);

    await db.client.pipelineSuggestion.create({ data: { userId, pipelineId: pipeline.pipelineId, text: "Say thanks twice" } });
    const learning = (await agent.get("/api/learning").expect(200)).body as LearningView;
    expect(learning.suggestions.map((s) => s.pipelineName)).toEqual([SHOWN]);

    const chat = (await agent.post("/api/builder/chats").send({ pipelineId: pipeline.pipelineId }).expect(201)).body as BuilderChatView;
    expect(chat.pipelineName).toBe(SHOWN);
    expect(chat.suggestions.map((s) => s.pipelineName)).toEqual([SHOWN]);

    await db.client.scheduledStart.deleteMany();
    await db.client.pipelineSuggestion.deleteMany();
    await db.client.run.deleteMany();
  });

  it("in what uses a credential, an email account and a Google account", async () => {
    const credential = (
      await agent
        .post("/api/credentials")
        .send({ name: "shop", allowedHosts: ["shop.example.com"], username: "me@example.com", kind: "PASSWORD", secret: "made-up-Q1" })
        .expect(201)
    ).body as CredentialView;
    const account = (
      await agent
        .post("/api/email-accounts")
        .send({ address: "me@mail.example", label: "Mail", imapHost: "imap.example.com", smtpHost: "smtp.example.com", password: "made-up-Q2" })
        .expect(201)
    ).body as EmailAccountView;
    const google = await db.client.googleAccount.create({
      data: {
        googleAccountId: randomUUID(),
        userId,
        email: "me@gmail.example",
        scopes: [],
        ciphertext: Buffer.alloc(16),
        iv: Buffer.alloc(12),
        authTag: Buffer.alloc(16),
        wrappedDek: Buffer.alloc(60),
      },
    });
    const { pipelineId } = pipeline;
    await db.client.binding.createMany({
      data: [
        { pipelineId, slot: "shop", credentialId: credential.credentialId },
        { pipelineId, slot: "mail", emailAccountId: account.emailAccountId },
        { pipelineId, slot: "calendar", googleAccountId: google.googleAccountId },
      ],
    });

    const credentials = (await agent.get("/api/credentials").expect(200)).body as CredentialView[];
    expect(credentials.flatMap((c) => c.usedBy.map((u) => u.name))).toEqual([SHOWN]);
    const accounts = (await agent.get("/api/email-accounts").expect(200)).body as EmailAccountView[];
    expect(accounts.flatMap((a) => a.usedBy.map((u) => u.name))).toEqual([SHOWN]);
    const status = (await agent.get("/api/google").expect(200)).body as GoogleStatusView;
    expect(status.accounts.flatMap((a) => a.usedBy.map((u) => u.name))).toEqual([SHOWN]);
    await db.client.binding.deleteMany();
  });

  it("in the Storm bot: its lists, what a name could be, a run by the shown name, /status", async () => {
    const later = (await agent.post("/api/pipelines").send({ source: PIPELINE("Answers later", "answers_later") }).expect(201)).body as PipelineDetailView;
    try {
      await telegram("/run");
      expect(sent().at(-1)).toBe("/run <pipeline>. Pipelines: Mail · Answers, Mail · Answers later");
      await telegram("/run answ");
      expect(sent().at(-1)).toBe('"answ" could be: Mail · Answers, Mail · Answers later. Pipelines: Mail · Answers, Mail · Answers later');
      await telegram("/run mail · answers later");
      expect(sent().at(-1)).toBe("Started Mail · Answers later.");
      await telegram("/status");
      expect(sent().at(-1)).toContain("\n• Mail · Answers later: ");
    } finally {
      await db.client.run.deleteMany();
      await db.client.pipeline.delete({ where: { pipelineId: later.pipelineId } });
    }
  });

  it("in the bot's messages once a proposal, or a batch of them, is decided", async () => {
    const one = await waiting();
    await agent.post(`/api/proposals/${one.proposalIds[0]}/reject`).send({}).expect(200);
    expect(edited().at(-1)).toContain(`\n\nStorm · ${SHOWN}: approve test.send?`);

    const batch = await waiting(2);
    await agent.post("/api/proposals/batch").send({ approve: batch.proposalIds }).expect(200);
    expect(edited().at(-1)).toMatch(new RegExp(`\\n\\nStorm · ${SHOWN}: 2 × reply$`));
    await db.client.run.deleteMany();
  });
});
