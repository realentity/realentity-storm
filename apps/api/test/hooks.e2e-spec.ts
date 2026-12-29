import { batchHash } from "@realentity/storm-crypto";
import { createPrismaConnection, Integrations, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import { type PipelineDetailView, type TelegramCommandsView, type WebhookView } from "@realentity/storm-shared";
import { defaultCatalog, type StepDefinition } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { createHmac } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { TelegramBot } from "../src/telegram/telegram-bot";
import { TELEGRAM_CHAT_IDLE_MS } from "../src/telegram/telegram-builder";
import { TELEGRAM_FETCH } from "../src/telegram/telegram-notices";
import { propose, say, ScriptedChat, statePlan } from "./support/scripted-chat";
import { freeName } from "./support/names";
import { APP_BOT_ID, createTestApp, withAppBot, withTelegram, type TestApp } from "./support/test-app";
import { inApp, inItsApp } from "./support/in-app";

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

const REPLY = `
title: Replies
steps:
  - id: reply
    type: test.send
    with: { to: "ana@acme.test", body: "Thanks" }
`;

const HOOK = (auth: string) => `
title: Hook ${auth}
trigger: { webhook: ${auth} }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "{{trigger.body}}" }
`;

const ME = 4242;
const SECRET = "s".repeat(40);
const ENV = { APP_ORIGIN: "https://storm.test" };
/** M63: the bot as Settings → Telegram saves it. */
const BOT = { botToken: `123456:${"a".repeat(35)}`, chatId: String(ME), webhookSecret: SECRET };

interface Call {
  method: string;
  /** M80: the bot's token it was sent with. */
  token: string;
  body: Record<string, unknown>;
}

interface Button {
  text: string;
  callback_data?: string;
  url?: string;
}

describe("M12: the Storm bot and webhooks", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;
  let calls: Call[];
  let updates = 0;
  const llm = new ScriptedChat();

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    const fakeFetch: typeof fetch = (input, init) => {
      calls.push({
        method: (input as string).split("/").pop()!,
        token: (input as string).split("/bot")[1]?.split("/")[0] ?? "",
        body: JSON.parse(init?.body as string) as Record<string, unknown>,
      });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 100 + calls.length } })));
    };
    api = await createTestApp({
      catalog: defaultCatalog().with(...TEST_STEPS),
      overrides: [{ provide: TELEGRAM_FETCH, useValue: fakeFetch }],
      builderLlm: llm,
    });
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    await withTelegram(api, BOT);
  });

  beforeEach(() => {
    calls = [];
    llm.reset();
  });

  afterEach(async () => {
    await db.client.builderChat.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.userSetting.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    for (const key of Object.keys(ENV)) delete process.env[key];
    await withTelegram(api, null);
    await db.close();
    await api.close();
  });

  const sent = (method = "sendMessage") => calls.filter((c) => c.method === method);
  const buttonsOf = (call: Call): Button[] =>
    (call.body.reply_markup as { inline_keyboard: Button[][] } | undefined)?.inline_keyboard.flat() ?? [];
  const queued = (name: string) =>
    db.client.$queryRaw<{ data: Record<string, unknown> }[]>`SELECT data FROM pgboss.job WHERE name = ${name} AND state = 'created'`;

  function message(text: string, from = ME, chat: { id: number; type: string } = { id: ME, type: "private" }, ageSeconds = 0) {
    return {
      update_id: ++updates,
      message: { message_id: updates, from: { id: from }, chat, date: Math.floor(Date.now() / 1000) - ageSeconds, text },
    };
  }

  function press(data: string, from = ME) {
    return {
      update_id: ++updates,
      callback_query: { id: `cb${updates}`, from: { id: from }, message: { message_id: 7, chat: { id: ME, type: "private" } }, data },
    };
  }

  const telegram = (update: unknown, secret: string | null = SECRET) => {
    const call = request(api.http).post("/api/hooks/telegram");
    return (secret === null ? call : call.set("x-telegram-bot-api-secret-token", secret)).send(update as object);
  };

  async function createPipeline(source: string, enabled = false): Promise<PipelineDetailView> {
    const pipeline = (
      await agent
        .post("/api/pipelines")
        .send(inApp(await freeName(db, source)))
        .expect(201)
    ).body as PipelineDetailView;
    if (enabled) await agent.patch(`/api/pipelines/${pipeline.pipelineId}`).send({ enabled: true }).expect(200);
    return pipeline;
  }

  /** A run waiting at a gate.act, as the worker leaves it. */
  async function waiting(payload: Record<string, unknown> = { to: "ana@acme.test", body: "Thanks" }, isNew = false): Promise<string> {
    const pipeline = await createPipeline(REPLY);
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
    });
    const gate = await db.client.step.create({
      data: { runId: run.runId, stepKey: "replyGate", type: "gate.act", status: "WAITING", startedAt: new Date() },
    });
    const proposal = await db.client.proposal.create({
      data: {
        userId,
        runId: run.runId,
        stepId: gate.stepId,
        stepKey: "reply",
        status: "PENDING_REVIEW",
        target: "ana@acme.test",
        targets: [{ field: "to", kind: "recipient", value: "ana@acme.test", basis: isNew ? null : "static", isNew }],
        originalPayload: payload as Prisma.InputJsonValue,
      },
    });
    return proposal.proposalId;
  }

  /** /inbox, and the Approve button of the one proposal it shows. */
  async function approveButton(): Promise<string> {
    await telegram(message("/inbox")).expect(200);
    const approve = buttonsOf(sent().at(-1)!).find((b) => b.text === "Approve");
    if (!approve?.callback_data) throw new Error("no Approve button");
    return approve.callback_data;
  }

  const answer = () => sent("answerCallbackQuery").at(-1)?.body.text;

  describe("M12-S2: only the user's private chat, with the bot's secret, and fresh commands", () => {
    it("answers a wrong or missing secret like an unknown path, and ignores everyone else", async () => {
      await telegram(message("/help"), "wrong-secret-".repeat(4)).expect(404);
      await telegram(message("/help"), null).expect(404);
      await telegram(message("/help", 999)).expect(200);
      await telegram(message("/help", ME, { id: -100, type: "group" })).expect(200);
      await telegram(message("/help", ME, { id: ME, type: "private" }, 600)).expect(200);
      await telegram(press("r:00000000-0000-4000-8000-000000000001", 999)).expect(200);
      expect(calls).toEqual([]);

      await telegram(message("/help")).expect(200);
      expect(sent()).toHaveLength(1);
      expect(sent()[0].body).toMatchObject({ chat_id: String(ME), text: expect.stringContaining("/run <pipeline>") as unknown });
    });
  });

  describe("M12-I3: commands and buttons", () => {
    it("/run starts a pipeline by name and links the run", async () => {
      const pipeline = await createPipeline(REPLY);
      await telegram(message("/run replies")).expect(200);
      const run = await db.client.run.findFirstOrThrow({ where: { pipelineVersion: { pipelineId: pipeline.pipelineId } } });
      expect(run).toMatchObject({ trigger: "telegram", dryRun: false, status: "QUEUED" });
      expect(await queued(QUEUES.runs)).toEqual([{ data: { runId: run.runId } }]);
      expect(sent()[0].body.text).toBe("Started Replies.");
      expect(buttonsOf(sent()[0])).toEqual([{ text: "Open the run", url: `https://storm.test/runs/${run.runId}` }]);

      await telegram(message("/run nothing")).expect(200);
      expect(sent()[1].body.text).toBe('No pipeline "nothing". Pipelines: Replies');
    });

    // M74-T2c2: as a text names it: by its acronym, `app/pipeline` for one in an App
    it("/run starts a pipeline by its acronym too, and one in an App as app/pipeline", async () => {
      await agent.post("/api/apps").send({ source: "title: Mail\ntypes:\n  note:\n    key: id\n    fields:\n      id: { type: text }\n" }).expect(201);
      const pipeline = await createPipeline(REPLY.replace("title: Replies", "title: Answers\nacronym: answer_mail\napp: mail"));
      expect(pipeline.acronym).toBe("answer_mail");
      await telegram(message("/run answer_mail")).expect(200);
      expect(sent()[0].body.text).toBe("Started Mail · Answers.");
      await telegram(message("/run mail/answer_mail")).expect(200);
      expect(sent()[1].body.text).toBe("Started Mail · Answers.");
      expect(await db.client.run.count({ where: { pipelineVersion: { pipelineId: pipeline.pipelineId } } })).toBe(2);
      await telegram(message("/run other/answer_mail")).expect(200);
      expect(sent()[2].body.text).toMatch(/^No pipeline "other\/answer_mail"\./);
      await db.client.run.deleteMany();
      await db.client.pipeline.deleteMany();
      await db.client.app.deleteMany();
    });

    it("/inbox shows a proposal; Approve approves it, the run goes on, the message says so", async () => {
      const proposalId = await waiting();
      const data = await approveButton();
      expect(sent()[0].body.text).toContain("Replies: approve test.send?\nTarget: ana@acme.test\n\nto: ana@acme.test\nbody: Thanks");

      await telegram(press(data)).expect(200);
      expect(answer()).toBe("Approved: it acts now");
      const proposal = await db.client.proposal.findUniqueOrThrow({ where: { proposalId }, include: { decision: true } });
      expect(proposal).toMatchObject({ status: "APPROVED", decision: { kind: "APPROVED" } });
      expect(await queued(QUEUES.runs)).toEqual([{ data: { runId: proposal.runId } }]);
      const edit = sent("editMessageText").at(-1)!;
      expect(edit.body).toMatchObject({ message_id: proposal.telegramMessageId, reply_markup: { inline_keyboard: [] } });
      expect(edit.body.text).toMatch(/^✅ Approved in Telegram\n\n/);
    });

    it("an email says whom it goes from, not its account's id, before and after the decision", async () => {
      const work = (
        await agent
          .post("/api/email-accounts")
          .send({
            address: "me@work.example",
            label: "Work",
            imapHost: "imap.example.com",
            smtpHost: "smtp.example.com",
            password: "app-password-Q7",
          })
          .expect(201)
      ).body as { emailAccountId: string };
      try {
        const pipeline = await createPipeline(
          "title: Work reply\nsteps:\n  - id: send\n    type: email.send\n    with: { to: ana@acme.test, subject: Hi, body: Hello, account: work }\n",
        );
        await agent
          .put(`/api/pipelines/${pipeline.pipelineId}/bindings`)
          .send({ work: { emailAccountId: work.emailAccountId } })
          .expect(200);
        const run = await db.client.run.create({
          data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
        });
        const gate = await db.client.step.create({
          data: { runId: run.runId, stepKey: "sendGate", type: "gate.act", status: "WAITING", startedAt: new Date() },
        });
        const { proposalId } = await db.client.proposal.create({
          data: {
            userId,
            runId: run.runId,
            stepId: gate.stepId,
            stepKey: "send",
            status: "PENDING_REVIEW",
            target: "ana@acme.test",
            originalPayload: { to: "ana@acme.test", subject: "Hi", body: "Hello", account: "work" },
          },
        });

        await telegram(message("/inbox")).expect(200);
        const text = sent().at(-1)!.body.text as string;
        // From first, then the fields as they will be sent (in the order the database keeps them).
        expect(text).toContain("\n\nFrom: me@work.example (Work)\n");
        expect(text).toContain("subject: Hi");
        expect(text).not.toContain("account:");

        await telegram(press(`r:${proposalId}`)).expect(200);
        expect(sent("editMessageText").at(-1)!.body.text).toContain("From: me@work.example (Work)");
      } finally {
        await db.client.emailAccount.deleteMany();
      }
    });

    it("Reject rejects; a decision in the app updates the bot's message", async () => {
      const first = await waiting();
      await telegram(message("/inbox")).expect(200);
      await telegram(press(`r:${first}`)).expect(200);
      expect(answer()).toBe("Rejected");
      expect((await db.client.proposal.findUniqueOrThrow({ where: { proposalId: first } })).status).toBe("REJECTED");

      const second = await waiting();
      await telegram(message("/inbox")).expect(200);
      await agent.post(`/api/proposals/${second}/approve`).send({}).expect(200);
      expect(sent("editMessageText").at(-1)!.body.text).toMatch(/^✅ Approved in the app\n\n/);
    });

    it("/pause and /resume turn the kill switch on and off", async () => {
      await telegram(message("/pause")).expect(200);
      expect((await db.client.userSetting.findUniqueOrThrow({ where: { userId } })).paused).toBe(true);
      await telegram(message("/run Replies")).expect(200);
      await telegram(message("/resume")).expect(200);
      expect((await db.client.userSetting.findUniqueOrThrow({ where: { userId } })).paused).toBe(false);
      expect(sent().map((c) => c.body.text)).toEqual([
        "Kill switch on: nothing runs or acts.",
        expect.stringMatching(/^No pipeline "Replies"|^Replies didn't start: /) as unknown,
        "Kill switch off: pipelines run again (stopped runs stay stopped).",
      ]);
    });
  });

  describe("M12-S3: Approve on Telegram only for what the message showed, still pending", () => {
    it("refuses a proposal already decided", async () => {
      const proposalId = await waiting();
      const data = await approveButton();
      await agent.post(`/api/proposals/${proposalId}/reject`).send({}).expect(200);
      await telegram(press(data)).expect(200);
      expect(answer()).toBe("Already rejected");
      expect((await db.client.proposal.findUniqueOrThrow({ where: { proposalId } })).status).toBe("REJECTED");
    });

    it("refuses a payload that changed since the message", async () => {
      const proposalId = await waiting();
      const data = await approveButton();
      await db.client.proposal.update({
        where: { proposalId },
        data: { originalPayload: { to: "ana@acme.test", body: "Something else" } },
      });
      await telegram(press(data)).expect(200);
      expect(answer()).toBe("It changed since this message: open it in Storm");
      expect((await db.client.proposal.findUniqueOrThrow({ where: { proposalId } })).status).toBe("PENDING_REVIEW");
    });

    it("offers no Approve for a payload too long to show, and refuses one pressed anyway", async () => {
      const proposalId = await waiting({ to: "ana@acme.test", body: "x".repeat(5000) });
      await telegram(message("/inbox")).expect(200);
      expect(buttonsOf(sent()[0]).map((b) => b.text)).toEqual(["Reject", "Open"]);
      await telegram(press(`a:${proposalId}:${"0".repeat(16)}`)).expect(200);
      expect(answer()).toBe("Too long to approve here: open it in Storm");
    });

    it("refuses a new target, and everything with approvals on Telegram off", async () => {
      const proposalId = await waiting(undefined, true);
      const data = await approveButton();
      await telegram(press(data)).expect(200);
      expect(answer()).toBe("New target ana@acme.test: approve it in Storm");

      await agent.put("/api/settings").send({ telegramApprovals: false }).expect(200);
      await telegram(press(data)).expect(200);
      expect(answer()).toBe("Approvals on Telegram are off (Settings): open it in Storm");
      await telegram(press(`r:${proposalId}`)).expect(200);
      expect((await db.client.proposal.findUniqueOrThrow({ where: { proposalId } })).status).toBe("PENDING_REVIEW");
    });
  });

  describe("webhooks", () => {
    async function withHook(auth: "token" | "hmac-sha256", enabled = true): Promise<{ pipeline: PipelineDetailView; hook: WebhookView }> {
      const pipeline = await createPipeline(HOOK(auth), enabled);
      const hook = (await agent.put(`/api/pipelines/${pipeline.pipelineId}/webhook`).expect(200)).body as WebhookView;
      return { pipeline, hook };
    }

    const call = (hook: WebhookView) => request(api.http).post(`/api${hook.path}`);

    it("M12-E1 (api): created with its secret shown once, rotated keeping its address, removed", async () => {
      // M63: the hooks address of Settings → Telegram.
      await agent.put("/api/settings").send({ hooksPublicUrl: "https://hooks.test/storm/" }).expect(200);
      const { pipeline, hook } = await withHook("token");
      expect(hook).toMatchObject({
        path: expect.stringMatching(/^\/hooks\/[A-Za-z0-9_-]{43}$/) as unknown,
        secret: expect.any(String) as unknown,
        lastCalledAt: null,
      });
      expect(hook.url).toBe(`https://hooks.test/storm/${hook.path.slice("/hooks/".length)}`);
      const read = (await agent.get(`/api/pipelines/${pipeline.pipelineId}/webhook`).expect(200)).body as { webhook: WebhookView };
      expect(read.webhook).not.toHaveProperty("secret");

      const rotated = (await agent.put(`/api/pipelines/${pipeline.pipelineId}/webhook`).expect(200)).body as WebhookView;
      expect(rotated.path).toBe(hook.path);
      expect(rotated.secret).not.toBe(hook.secret);
      await call(hook).set("authorization", `Bearer ${hook.secret}`).send({}).expect(401);
      await call(hook).set("authorization", `Bearer ${rotated.secret}`).send({}).expect(202);

      await agent.delete(`/api/pipelines/${pipeline.pipelineId}/webhook`).expect(204);
      expect(((await agent.get(`/api/pipelines/${pipeline.pipelineId}/webhook`).expect(200)).body as { webhook: null }).webhook).toBeNull();
      await call(hook).set("authorization", `Bearer ${rotated.secret}`).send({}).expect(404);
    });

    it("M12-S1: a token webhook takes only its bearer token; nothing is queued otherwise", async () => {
      const { hook } = await withHook("token");
      await call(hook).send({ ref: "x" }).expect(401);
      await call(hook).set("authorization", "Bearer wrong").send({ ref: "x" }).expect(401);
      await request(api.http)
        .post(`/api/hooks/${"A".repeat(43)}`)
        .set("authorization", `Bearer ${hook.secret}`)
        .send({})
        .expect(404);
      await request(api.http).post("/api/hooks/not-a-hook").send({}).expect(404);
      await call(hook)
        .set("authorization", `Bearer ${hook.secret}`)
        .send({ text: "x".repeat(70 * 1024) })
        .expect(413);
      expect(await queued(QUEUES.webhooks)).toEqual([]);

      await call(hook).set("authorization", `Bearer ${hook.secret}`).set("x-github-event", "push").send({ ref: "x" }).expect(202);
      const [job] = await queued(QUEUES.webhooks);
      expect(job.data).toMatchObject({ webhookId: hook.path.slice(7), signature: null, event: "push" });
      expect(Buffer.from(job.data.body as string, "base64").toString()).toBe('{"ref":"x"}');
    });

    it("M12-S1: a disabled pipeline, or one whose trigger isn't a webhook, has no webhook", async () => {
      const { hook } = await withHook("token", false);
      await call(hook).set("authorization", `Bearer ${hook.secret}`).send({}).expect(404);
      const manual = await createPipeline(REPLY, true);
      const other = (await agent.put(`/api/pipelines/${manual.pipelineId}/webhook`).expect(200)).body as WebhookView;
      await call(other).set("authorization", `Bearer ${other.secret}`).send({}).expect(404);
    });

    it("an hmac-sha256 webhook needs a signature header; the worker checks it against the bytes as sent", async () => {
      const { hook } = await withHook("hmac-sha256");
      const body = '{ "ref" : "refs/heads/main" }';
      await call(hook).set("content-type", "application/json").send(body).expect(401);
      const signature = `sha256=${createHmac("sha256", hook.secret!).update(body).digest("hex")}`;
      await call(hook).set("content-type", "application/json").set("x-hub-signature-256", signature).send(body).expect(202);
      const [job] = await queued(QUEUES.webhooks);
      expect(job.data).toMatchObject({ signature });
      expect(Buffer.from(job.data.body as string, "base64").toString()).toBe(body);
    });
  });
  // M15: facts on the Profile page; a run's question answered on its page or by a Telegram reply.
  describe("M15: facts and questions", () => {
    afterEach(async () => {
      await db.client.fact.deleteMany();
    });

    /** A run waiting for the user's answer, as the worker's Asker leaves it: the question (asked on Telegram) and the wait. */
    async function asked(options: string[] = [], telegramMessageId = 777) {
      const pipeline = await createPipeline(REPLY);
      const run = await db.client.run.create({
        data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
      });
      const question = await db.client.question.create({
        data: { userId, runId: run.runId, stepKey: "map", question: "Salary expectation", options, site: "ats.test", telegramMessageId },
      });
      const wait = await db.client.takeover.create({
        data: { runId: run.runId, stepKey: "map", status: "OPEN", reason: "A question for you", waitsFor: "answer" },
      });
      return { run, question, wait };
    }
    const reply = (text: string, to: number) => ({
      ...message(text),
      message: { ...message(text).message, reply_to_message: { message_id: to } },
    });

    it("a reply on Telegram answers the question: a fact, the run goes on, and the bot says so", async () => {
      const { run, question, wait } = await asked();
      await telegram(reply("4 000 EUR net", 777)).expect(200);

      expect(await db.client.question.findUniqueOrThrow({ where: { questionId: question.questionId } })).toMatchObject({
        status: "ANSWERED",
        answer: "4 000 EUR net",
      });
      const fact = await db.client.fact.findFirstOrThrow({ where: { userId } });
      expect(fact).toMatchObject({
        question: "Salary expectation",
        answer: "4 000 EUR net",
        source: "ASKED",
        site: "ats.test",
        runId: run.runId,
      });
      expect(await db.client.question.findUniqueOrThrow({ where: { questionId: question.questionId } })).toMatchObject({
        factId: fact.factId,
      });
      expect(await db.client.takeover.findUniqueOrThrow({ where: { takeoverId: wait.takeoverId } })).toMatchObject({ status: "CONTINUED" });
      expect(sent().at(-1)?.body.text).toBe('Thanks: "Salary expectation" is 4 000 EUR net. Kept for the next forms; the run goes on.');

      // Again: already answered, said so; a reply to another message is no answer: it goes to the builder (M21).
      await telegram(reply("5 000", 777)).expect(200);
      expect(sent().at(-1)?.body.text).toBe("Not taken: Already answered");
      llm.answer(say("What should the pipeline do?"));
      await telegram(reply("hello", 12345)).expect(200);
      await api.app.get(TelegramBot).settled();
      expect(sent().at(-1)?.body.text).toBe("What should the pipeline do?\n\n(/new starts over)");
      // Only the user's chat answers.
      const other = await asked([], 778);
      await telegram({
        ...reply("1 EUR", 778),
        message: { ...reply("1 EUR", 778).message, from: { id: 1 }, chat: { id: 1, type: "private" } },
      }).expect(200);
      expect(await db.client.question.findUniqueOrThrow({ where: { questionId: other.question.questionId } })).toMatchObject({
        status: "OPEN",
      });
    });

    it("answered on the run page: shown there while open; a choice must be one of its options", async () => {
      const { run, question } = await asked(["Immediately", "1 month", "3 months"]);
      const detail = (await agent.get(`/api/runs/${run.runId}`).expect(200)).body as {
        question: { questionId: string; options: string[] } | null;
      };
      expect(detail.question).toMatchObject({ questionId: question.questionId, options: ["Immediately", "1 month", "3 months"] });

      await agent.post(`/api/questions/${question.questionId}/answer`).send({ answer: "two weeks" }).expect(400);
      const answered = await agent.post(`/api/questions/${question.questionId}/answer`).send({ answer: "1 MONTH" }).expect(200);
      expect(answered.body).toMatchObject({ status: "ANSWERED", answer: "1 month" });
      await agent.post(`/api/questions/${question.questionId}/answer`).send({ answer: "1 month" }).expect(409);
      expect(((await agent.get(`/api/runs/${run.runId}`).expect(200)).body as { question: unknown }).question).toBeNull();
    });

    it("facts on the Profile page: added, edited, one per question, deleted", async () => {
      const created = (await agent.post("/api/facts").send({ question: "Willing to relocate?", answer: "No" }).expect(201)).body as {
        factId: string;
      };
      await agent.post("/api/facts").send({ question: "willing to relocate", answer: "Yes" }).expect(409);
      const edited = await agent
        .put(`/api/facts/${created.factId}`)
        .send({ question: "Willing to relocate?", answer: "Within the EU" })
        .expect(200);
      expect(edited.body).toMatchObject({ answer: "Within the EU", source: "ME" });
      expect(((await agent.get("/api/facts").expect(200)).body as unknown[]).length).toBe(1);
      await agent.delete(`/api/facts/${created.factId}`).expect(204);
      expect((await agent.get("/api/facts").expect(200)).body).toEqual([]);
    });
  });

  describe("M21: the builder on Telegram", () => {
    const MORNING = {
      title: "Morning hi",
      trigger: { schedule: "0 8 * * *", tz: "Europe/Sofia" },
      steps: [{ id: "tell", type: "notify.telegram", with: { text: "hi" } }],
    };
    const bot = () => api.app.get(TelegramBot);

    /** A sentence to the bot, and the bot's answer once the builder has answered. */
    async function talk(text: string): Promise<Call> {
      await telegram(message(text)).expect(200);
      await bot().settled();
      return sent().at(-1)!;
    }
    const button = (call: Call, text: string) => buttonsOf(call).find((b) => b.text === text)?.callback_data;
    const chats = () => db.client.builderChat.findMany({ orderBy: { dateCreated: "asc" }, include: { messages: true } });
    /** M70-T1: a new idea is said back first (a brief); the answers scripted already come after it. */
    async function briefed(): Promise<Call> {
      llm.first(...statePlan());
      return talk("I have an idea.");
    }

    // M21-I1
    it("a sentence gets the builder's answer and proposal; Save makes v1, Turn on enables it", async () => {
      llm.answer(propose(MORNING, "Says hi every morning"), say("Here it is: a hi at 8 every morning."));
      // M70-T2: the brief, a card on the Builder page, comes as lines before the question; nothing to save yet.
      const brief = await briefed();
      expect(String(brief.body.text).split("\n")).toEqual([
        "What I'll make: Drafts a reply to each recruiter who writes to me, for me to approve.",
        "Pipeline Recruiter replies, every 15 minutes: reads new email, keeps recruiters', drafts a reply (waits for you: each reply; sends: the reply, to the sender)",
        "",
        // M72-T5: what building it costs, about.
        "About $0.12 to $0.20 to build its part (a rough estimate).",
        "",
        "That's what I'd build: agreed?",
        "",
        "(/new starts over)",
      ]);
      expect(buttonsOf(brief).map((b) => b.text)).toEqual(["Open in Storm"]);
      const reply = await talk("Say hi to me every morning at 8");

      expect(sent("sendChatAction").length).toBeGreaterThan(0);
      expect(String(reply.body.text).split("\n")).toEqual([
        "Here it is: a hi at 8 every morning.",
        "",
        "Proposal: Says hi every morning",
        "Morning hi, on the schedule 0 8 * * * (Europe/Sofia)",
        "1. tell: notify.telegram",
        "",
        "(/new starts over)",
      ]);
      const [chat] = await chats();
      expect(buttonsOf(reply).map((b) => b.text)).toEqual(["Save", "Dry run", "Open in Storm"]);
      expect(buttonsOf(reply).at(-1)?.url).toBe(`https://storm.test/builder/${chat.builderChatId}`);

      await telegram(press(button(reply, "Save")!)).expect(200);
      expect(answer()).toBe("Saved");
      const pipeline = await db.client.pipeline.findFirstOrThrow({ where: { name: "Morning hi" } });
      expect(pipeline.enabled).toBe(false);
      const saved = sent().at(-1)!;
      expect(saved.body.text).toBe("Saved: Morning hi v1. It is off: Turn on to run it on the schedule 0 8 * * * (Europe/Sofia).");

      await telegram(press(button(saved, "Turn on")!)).expect(200);
      expect(answer()).toBe("Turned on");
      expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: pipeline.pipelineId } })).enabled).toBe(true);
      expect(sent().at(-1)?.body.text).toBe("Morning hi is on: it runs on its trigger.");
    });

    it("Dry run makes the proposal a draft and starts a dry run", async () => {
      llm.answer(propose(MORNING), say("Try it."));
      await briefed();
      const reply = await talk("Say hi every morning");
      await telegram(press(button(reply, "Dry run")!)).expect(200);
      expect(answer()).toBe("Dry run started");
      const run = await db.client.run.findFirstOrThrow({ where: { dryRun: true } });
      expect(buttonsOf(sent().at(-1)!).at(-1)?.url).toBe(`https://storm.test/runs/${run.runId}`);
    });

    // M21-I2
    it("the next sentence continues the chat; /new and two idle hours start a new one; /edit chats about a pipeline", async () => {
      llm.answer(say("What should it say?"));
      await talk("A morning message");
      llm.answer(say("Got it."));
      await talk("Just hi");
      expect((await chats()).map((c) => c.messages.length)).toEqual([4]);
      // The second turn saw the first.
      expect(JSON.stringify(llm.last.messages)).toContain("A morning message");

      await telegram(message("/new")).expect(200);
      expect(sent().at(-1)?.body.text).toMatch(/^New chat/);
      llm.answer(say("Sure."));
      await talk("Something else");
      expect((await chats()).map((c) => c.messages.length)).toEqual([4, 2]);

      const [, second] = await chats();
      await db.client
        .$executeRaw`UPDATE "BuilderChats" SET "dateUpdated" = ${new Date(Date.now() - TELEGRAM_CHAT_IDLE_MS - 60_000)} WHERE "builderChatId" = ${second.builderChatId}::uuid`;
      llm.answer(say("Hello again."));
      await talk("Later that day");
      expect((await chats()).map((c) => c.messages.length)).toEqual([4, 2, 2]);

      const pipeline = await createPipeline(REPLY);
      await telegram(message("/edit repl")).expect(200);
      expect(sent().at(-1)?.body.text).toBe("Talking about Replies v1: what should change?");
      llm.answer(say("I'll make it shorter."));
      await talk("Shorter replies");
      const last = (await chats()).at(-1)!;
      expect(last).toMatchObject({ pipelineId: pipeline.pipelineId });
      expect(last.messages).toHaveLength(2);
      expect(JSON.stringify(llm.last.messages)).toContain("title: Replies");
    });

    // M21-S1
    it("only the user's private chat reaches the builder; a superseded or saved proposal's button changes nothing", async () => {
      await telegram(message("Make me a pipeline", 999)).expect(200);
      await telegram(message("Make me a pipeline", ME, { id: -100, type: "group" })).expect(200);
      await bot().settled();
      expect(llm.requests).toHaveLength(0);
      expect(calls).toEqual([]);

      llm.answer(propose(MORNING, "First"), say("One."));
      await briefed();
      const first = await talk("Say hi every morning");
      llm.answer(propose({ ...MORNING, title: "Evening hi" }, "Second", "morning_hi"), say("Two."));
      const second = await talk("No, in the evening");

      await telegram(press(button(first, "Save")!)).expect(200);
      expect(answer()).toBe("This proposal was superseded");
      await telegram(press(button(second, "Save")!)).expect(200);
      await telegram(press(button(second, "Save")!)).expect(200);
      expect(answer()).toBe("This proposal was saved");
      expect((await db.client.pipeline.findMany()).map((p) => p.name)).toEqual(["Evening hi"]);
      expect(await db.client.pipelineVersion.count()).toBe(1);

      await telegram(press(`bs:${"0".repeat(8)}-0000-0000-0000-000000000000`)).expect(200);
      expect(answer()).toBe("That proposal is gone");
    });

    it("a pipeline of an App waits only for the App's slots it uses: Turn on for one that uses none, the slot named for one that does", async () => {
      const source = 'title: Ops tg\ntypes:\n  incident:\n    key: id\n    fields: { id: { type: text } }\nneeds:\n  database: { kind: credential, type: database, label: "The database to check" }\n';
      await agent.post("/api/apps").send({ source }).expect(201);
      try {
        llm.answer(propose({ ...MORNING, app: "ops_tg" }), say("Here it is."));
        await briefed();
        await telegram(press(button(await talk("Say hi every morning"), "Save")!)).expect(200);
        const hi = sent().at(-1)!;
        expect(hi.body.text).toBe("Saved: Morning hi v1. It is off: Turn on to run it on the schedule 0 8 * * * (Europe/Sofia).");
        expect(buttonsOf(hi).map((b) => b.text)).toContain("Turn on");

        const checks = {
          title: "Checks",
          app: "ops_tg",
          trigger: { schedule: "0 * * * *", tz: "Europe/Sofia" },
          steps: [{ id: "rows", type: "db.query", with: { connection: "{{cred:database}}", sql: "SELECT 1" } }],
        };
        await telegram(message("/new")).expect(200);
        llm.answer(propose(checks), say("Here it is."));
        await briefed();
        await telegram(press(button(await talk("Check my database every hour"), "Save")!)).expect(200);
        const check = sent().at(-1)!;
        expect(check.body.text).toBe('Saved: Checks v1. It needs "The database to check": choose it on its page.');
        expect(buttonsOf(check).map((b) => b.text)).not.toContain("Turn on");
      } finally {
        await db.client.pipeline.deleteMany();
        await db.client.app.deleteMany();
      }
    });

    it("says when the builder can't answer", async () => {
      llm.answer(() => {
        throw new Error("overloaded");
      });
      const reply = await talk("Say hi");
      expect(reply.body.text).toMatch(/^The builder failed: /);
    });
  });

  // M80-T2, U1, S1 (the api's half): an App bot's updates, at its own address
  describe("M80: App bots", () => {
    const APP_BOT_TOKEN = `223344:${"m".repeat(35)}`;
    const KEEP = (command: string, name: string) => `
title: ${name}
trigger: { on: telegram.command, command: ${command}, description: "Keep one: /${command} text" }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "{{trigger.text}}" }
`;
    const toBot = (update: unknown, secret: string | null = SECRET, botId: string = APP_BOT_ID) => {
      const call = request(api.http).post(`/api/hooks/telegram/${botId}`);
      return (secret === null ? call : call.set("x-telegram-bot-api-secret-token", secret)).send(update as object);
    };
    const photo = (caption?: string, from = ME) => ({
      update_id: ++updates,
      message: {
        message_id: updates,
        from: { id: from },
        chat: { id: from, type: "private" },
        date: Math.floor(Date.now() / 1000),
        ...(caption ? { caption } : {}),
        photo: [{ file_id: "receipt-id", file_size: 5_000 }],
      },
    });
    /** Two command pipelines, on, each in an App of its own; the first's App on the App bot, with it as the default. */
    async function setUp(withDefault = true) {
      const memo = await createPipeline(KEEP("memo", "Keep a memo"), true);
      const task = await createPipeline(KEEP("task", "Add a task"), true);
      const { appId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: memo.pipelineId }, select: { appId: true } });
      await withAppBot(api, { botToken: APP_BOT_TOKEN, appIds: [appId], defaultPipelineId: withDefault ? memo.pipelineId : null });
      calls = [];
      return { memo, task, appId };
    }
    const runsOf = (pipelineId: string) => db.client.run.findMany({ where: { pipelineVersion: { pipelineId } }, orderBy: { startedAt: "asc" } });

    afterEach(async () => {
      await withAppBot(api, null);
      await withTelegram(api, BOT);
    });

    it("a photo or a message without a command is the default command; its own commands work; the answer comes from it", async () => {
      const { memo } = await setUp();
      await toBot(photo()).expect(200);
      await toBot(photo("Washing machine")).expect(200);
      await toBot(message("Buy bread #home")).expect(200);
      await toBot(message("/memo Call Ana")).expect(200);
      await toBot(message("/memo@app_test_bot typed with the bot's name")).expect(200);

      const runs = await runsOf(memo.pipelineId);
      expect(runs.map((r) => r.triggerData)).toMatchObject([
        { command: "memo", text: "", file: { telegramFileId: "receipt-id", mime: "image/jpeg", botId: APP_BOT_ID } },
        { command: "memo", text: "Washing machine", file: { telegramFileId: "receipt-id", botId: APP_BOT_ID } },
        { command: "memo", text: "Buy bread #home", file: null },
        { command: "memo", text: "Call Ana", file: null },
        { command: "memo", text: "typed with the bot's name", file: null },
      ]);
      expect(runs.every((r) => r.trigger === "telegram")).toBe(true);
      expect(sent().map((c) => [c.token, c.body.text])).toEqual(Array(5).fill([APP_BOT_TOKEN, "On it: Keep a memo."]));
    });

    it("answers anything else with its commands, on it: Storm's own, another App's, /start; never the builder", async () => {
      const { memo, task } = await setUp();
      for (const text of ["/run Keep a memo", "/task Buy milk", "/status", "/new", "/start", "/help"]) await toBot(message(text)).expect(200);
      expect(await db.client.run.count({ where: { pipelineVersion: { pipelineId: { in: [memo.pipelineId, task.pipelineId] } } } })).toBe(0);
      expect(llm.requests).toHaveLength(0);
      const answers = sent();
      expect(answers.every((c) => c.token === APP_BOT_TOKEN)).toBe(true);
      expect(answers[0].body.text).toBe(
        [
          "/run isn't on @app_test_bot.",
          "@app_test_bot:",
          "/memo: Keep one: /memo text",
          "A message or a file without a command: /memo.",
          "Storm's own commands, the builder and approvals are on the Storm bot.",
        ].join("\n"),
      );
      expect(answers[1].body.text).toContain("/task isn't on @app_test_bot.");
      expect(answers[4].body.text).toMatch(/^@app_test_bot:/);
      expect(answers[5].body.text).not.toContain("isn't on");
    });

    it("without a default, a message or a photo without a command gets its commands", async () => {
      const { memo } = await setUp(false);
      await toBot(message("Buy bread")).expect(200);
      await toBot(photo()).expect(200);
      expect(await runsOf(memo.pipelineId)).toHaveLength(0);
      expect(sent().map((c) => c.body.text)).toEqual(Array(2).fill(expect.not.stringContaining("without a command") as unknown));
    });

    it("on the Storm bot, a command of an App on a bot of its own says where it is; the other Apps' as before", async () => {
      const { memo, task } = await setUp();
      await telegram(message("/memo Call Ana")).expect(200);
      expect(sent().at(-1)).toMatchObject({ token: BOT.botToken, body: { text: "/memo is on @app_test_bot: send it there." } });
      expect(await runsOf(memo.pipelineId)).toHaveLength(0);
      await telegram(message("/task Buy milk")).expect(200);
      expect(await runsOf(task.pipelineId)).toHaveLength(1);

      // The App bot off (or removed): its App is on the Storm bot again.
      await db.client.integration.update({ where: { integrationId: APP_BOT_ID }, data: { enabled: false } });
      api.app.get(Integrations).forget();
      await telegram(message("/memo Call Ana")).expect(200);
      expect(await runsOf(memo.pipelineId)).toHaveLength(1);
    });

    it("takes only the Storm bot's secret, a bot that is there and on, while the Storm bot is on; only from you", async () => {
      const { memo } = await setUp();
      await toBot(message("Buy bread"), null).expect(404);
      await toBot(message("Buy bread"), "wrong").expect(404);
      await toBot(message("Buy bread"), SECRET, "00000000-0000-4000-8000-000000000000").expect(404);
      await toBot(message("Buy bread"), SECRET, "not-a-bot").expect(404);
      // From someone else, in a group, or late: ignored without an answer.
      await toBot(message("Buy bread", 777, { id: 777, type: "private" })).expect(200);
      await toBot(message("Buy bread", ME, { id: -100, type: "group" })).expect(200);
      await toBot(message("Buy bread", ME, { id: ME, type: "private" }, 600)).expect(200);
      await toBot(photo(undefined, 777)).expect(200);
      expect(sent()).toHaveLength(0);
      expect(await runsOf(memo.pipelineId)).toHaveLength(0);

      await db.client.integration.update({ where: { integrationId: APP_BOT_ID }, data: { enabled: false } });
      api.app.get(Integrations).forget();
      await toBot(message("Buy bread")).expect(404);
      await db.client.integration.update({ where: { integrationId: APP_BOT_ID }, data: { enabled: true } });
      await db.client.integration.updateMany({ where: { kind: "TELEGRAM" }, data: { enabled: false } });
      api.app.get(Integrations).forget();
      await toBot(message("Buy bread")).expect(404);
    });

    // M80-T3: each bot's menu; /help and Settings say where each command is.
    it("each bot has its menu: the Storm bot its own and the other Apps', an App bot its Apps'; /help and Settings say which", async () => {
      const { memo, task } = await setUp();
      // A change of what is on: the menus are sent again, each to its bot.
      await agent.patch(`/api/pipelines/${task.pipelineId}`).send({ enabled: false }).expect(200);
      await agent.patch(`/api/pipelines/${task.pipelineId}`).send({ enabled: true }).expect(200);
      const menuOf = (token: string) => (sent("setMyCommands").filter((c) => c.token === token).at(-1)?.body.commands as { command: string }[] | undefined)?.map((c) => c.command);
      expect(menuOf(BOT.botToken)).toEqual(["run", "status", "inbox", "pause", "resume", "new", "edit", "help", "task"]);
      expect(menuOf(APP_BOT_TOKEN)).toEqual(["memo"]);
      expect(sent("setMyCommands").find((c) => c.token === APP_BOT_TOKEN)!.body.scope).toEqual({ type: "chat", chat_id: ME });

      await telegram(message("/help")).expect(200);
      const help = sent().at(-1)!.body.text as string;
      expect(help).toContain("/task: Keep one: /task text");
      expect(help).not.toContain("/memo:");
      expect(help.split("\n").at(-1)).toBe("On @app_test_bot: /memo");

      const listed = ((await agent.get("/api/telegram/commands").expect(200)).body as TelegramCommandsView).commands;
      expect(listed.filter((c) => c.pipeline).map((c) => [c.command, c.bot])).toEqual([
        ["memo", "@app_test_bot"],
        ["task", null],
      ]);
      expect(listed.filter((c) => !c.pipeline).every((c) => c.bot === null)).toBe(true);

      // Its last command off: its menu is taken away.
      await agent.patch(`/api/pipelines/${memo.pipelineId}`).send({ enabled: false }).expect(200);
      expect(sent("deleteMyCommands")).toMatchObject([{ token: APP_BOT_TOKEN, body: { scope: { type: "chat", chat_id: ME } } }]);
    });

    it("a button pressed on it says to open the Storm bot", async () => {
      await setUp();
      await toBot(press("approve:x:y")).expect(200);
      expect(sent("answerCallbackQuery")).toMatchObject([{ token: APP_BOT_TOKEN, body: { text: "Open it on the Storm bot" } }]);
    });
  });

  // M49-U1, I1 (the api's half), S1: a pipeline's command on the bot
  describe("M49: commands of pipelines", () => {
    const THING = (command = "thing", name = "Add a thing") => `
title: ${name}
trigger: { on: telegram.command, command: ${command}, description: "Add a thing: /${command} milk" }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "{{trigger.text}}" }
`;
    const photo = (caption: string | undefined, from = ME) => ({
      update_id: ++updates,
      message: {
        message_id: updates,
        from: { id: from },
        chat: { id: from, type: "private" },
        date: Math.floor(Date.now() / 1000),
        ...(caption ? { caption } : {}),
        photo: [
          { file_id: "small-id", file_size: 900 },
          { file_id: "large-id", file_size: 90_000 },
        ],
      },
    });

    it("starts its pipeline once it is on, with the text after it and a photo sent with it; the menu follows", async () => {
      const pipeline = await createPipeline(THING());
      await telegram(message("/thing milk")).expect(200);
      expect(sent().at(-1)!.body.text).not.toContain("On it");
      expect(await db.client.run.count()).toBe(0);

      await agent.patch(`/api/pipelines/${pipeline.pipelineId}`).send({ enabled: true }).expect(200);
      const menu = sent("setMyCommands").at(-1)!.body;
      expect(menu.scope).toEqual({ type: "chat", chat_id: ME });
      expect((menu.commands as { command: string }[]).map((c) => c.command)).toEqual([
        "run",
        "status",
        "inbox",
        "pause",
        "resume",
        "new",
        "edit",
        "help",
        "thing",
      ]);
      expect((menu.commands as { command: string; description: string }[]).at(-1)!.description).toBe("Add a thing: /thing milk");

      await telegram(message("/thing Buy milk\nand bread")).expect(200);
      const run = await db.client.run.findFirstOrThrow({ where: { pipelineVersion: { pipelineId: pipeline.pipelineId } } });
      expect(run).toMatchObject({ trigger: "telegram", dryRun: false, status: "QUEUED" });
      expect(run.triggerData).toMatchObject({ command: "thing", text: "Buy milk\nand bread", file: null });
      expect(sent().at(-1)!.body.text).toBe("On it: Add a thing.");

      await telegram(photo("/thing Washing machine")).expect(200);
      const second = await db.client.run.findFirstOrThrow({
        where: { pipelineVersion: { pipelineId: pipeline.pipelineId }, runId: { not: run.runId } },
      });
      expect(second.triggerData).toMatchObject({
        text: "Washing machine",
        file: { telegramFileId: "large-id", mime: "image/jpeg", size: 90_000 },
      });

      // A photo without a command; /help lists the pipeline's command.
      await telegram(photo(undefined)).expect(200);
      expect(sent().at(-1)!.body.text).toContain("with a command as its caption");
      await telegram(message("/help")).expect(200);
      expect(sent().at(-1)!.body.text).toContain("/thing: Add a thing: /thing milk");

      // Off: out of the menu.
      await agent.patch(`/api/pipelines/${pipeline.pipelineId}`).send({ enabled: false }).expect(200);
      expect((sent("setMyCommands").at(-1)!.body.commands as { command: string }[]).map((c) => c.command)).not.toContain("thing");
    });

    it("Settings lists every command: Storm's own, then the pipelines', those off too and who has a command now", async () => {
      const commands = async () => (await agent.get("/api/telegram/commands").expect(200)).body as TelegramCommandsView;
      const first = await createPipeline(THING("thing", "Add a thing"));
      const second = await createPipeline(THING("thing", "Another thing"));

      const before = await commands();
      expect(before.configured).toBe(true);
      expect(before.commands.filter((c) => c.pipeline === null).map((c) => c.command)).toEqual(["run", "status", "inbox", "pause", "resume", "new", "edit", "help"]);
      expect(before.commands.filter((c) => c.pipeline !== null)).toEqual([
        {
          command: "thing",
          description: "Add a thing: /thing milk",
          pipeline: { pipelineId: first.pipelineId, name: "Add a thing", enabled: false, appId: expect.any(String) as unknown },
          answers: false,
          takenBy: null,
          bot: null,
        },
        expect.objectContaining({ command: "thing", pipeline: expect.objectContaining({ name: "Another thing" }) as unknown, answers: false, takenBy: null }),
      ]);

      // One on: it answers, listed first; the other says who has its command.
      await agent.patch(`/api/pipelines/${second.pipelineId}`).send({ enabled: true }).expect(200);
      expect((await commands()).commands.filter((c) => c.pipeline !== null).map((c) => [c.pipeline!.name, c.answers, c.takenBy])).toEqual([
        ["Another thing", true, null],
        ["Add a thing", false, "Another thing"],
      ]);
      await request(api.http).get("/api/telegram/commands").expect(401);
    });

    it("refuses a command another pipeline that is on has, or one of the bot's own", async () => {
      await createPipeline(THING("thing", "Add a thing"), true);
      const other = await createPipeline(THING("thing", "Another thing"));
      const refused = await agent.patch(`/api/pipelines/${other.pipelineId}`).send({ enabled: true }).expect(409);
      expect((refused.body as { message: string }).message).toBe(
        `/thing is already "Add a thing"'s command: switch that one off, or give this one another, e.g. another_thing_thing`,
      );
      // A new version of a pipeline that is on, taking a command that is taken: refused too.
      const third = await createPipeline(THING("third", "Third thing"), true);
      await agent
        .post(`/api/pipelines/${third.pipelineId}/versions`)
        .send(inItsApp(third, THING("thing", "Third thing")))
        .expect(409);

      const own = await agent
        .post("/api/pipelines")
        .send(inApp(THING("inbox", "Inbox thing")))
        .expect(400);
      expect(JSON.stringify(own.body)).toContain("that is one of the Storm bot's own commands");
    });

    it("ignores a command from another chat", async () => {
      await createPipeline(THING(), true);
      calls = [];
      await telegram(message("/thing milk", 999, { id: 999, type: "private" })).expect(200);
      await telegram(photo("/thing milk", 999)).expect(200);
      expect(await db.client.run.count()).toBe(0);
      expect(sent()).toHaveLength(0);
    });
  });

  // M53-I2: a step's batch told in one message, approved at once; a batch changed since refuses
  describe("Approve all", () => {
    async function batch(): Promise<{ runId: string; ids: string[] }> {
      const pipeline = await createPipeline(REPLY);
      const run = await db.client.run.create({
        data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
      });
      const ids: string[] = [];
      for (const [index, to] of ["ana@acme.test", "bob@acme.test", "cy@acme.test"].entries()) {
        const gate = await db.client.step.create({
          data: { runId: run.runId, stepKey: "replyGate", itemIndex: index, type: "gate.act", status: "WAITING", startedAt: new Date() },
        });
        const proposal = await db.client.proposal.create({
          data: {
            userId,
            runId: run.runId,
            stepId: gate.stepId,
            stepKey: "reply",
            itemIndex: index,
            status: "PENDING_REVIEW",
            target: to,
            originalPayload: { to, body: "Thanks" },
            telegramMessageId: 7,
          },
        });
        ids.push(proposal.proposalId);
      }
      return { runId: run.runId, ids };
    }

    it("approves the batch the message told, and says so on it once", async () => {
      const { runId, ids } = await batch();
      await telegram(press(`b:${runId}:${batchHash(ids)}`)).expect(200);
      expect(answer()).toBe("Approved 3: they act now");
      expect(await db.client.proposal.count({ where: { runId, status: "APPROVED" } })).toBe(3);
      expect(sent("editMessageText").map((c) => c.body.text)).toEqual([expect.stringMatching(/^✅ 3 approved in Telegram\n\nStorm · /)]);
    });

    it("refuses a batch that changed since the message", async () => {
      const { runId, ids } = await batch();
      await agent.post(`/api/proposals/${ids[0]}/reject`).send({}).expect(200);
      // Rejecting one in the app leaves the batch's message as it is.
      expect(sent("editMessageText")).toEqual([]);
      await telegram(press(`b:${runId}:${batchHash(ids)}`)).expect(200);
      expect(answer()).toBe("It changed since this message: open the inbox");
      expect(await db.client.proposal.count({ where: { runId, status: "APPROVED" } })).toBe(0);
    });
  });
});
