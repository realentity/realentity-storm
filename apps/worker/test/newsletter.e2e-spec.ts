import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, entityItem, readAppSource } from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, type StepContext } from "../src/runner/step-executor";
import { DedupeStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { MapStep } from "../src/steps/map-alert-steps";
import { bindSlots, Counting, createVersion } from "./support/test-steps";
import { createRow, keepTypes, readItems, saveRow, typeIdOf } from "./support/type-ids";

jest.setTimeout(60_000);

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

/** An email as email.fetch reads it. */
const email = (
  uid: number,
  from: string,
  subject: string,
  text: string,
  inReplyTo: string | null = null,
  bounce: { recipient: string; status: string; permanent: boolean } | null = null,
) => ({
  uid,
  messageId: `<${uid}@mail.example>`,
  threadId: inReplyTo ?? `<${uid}@mail.example>`,
  inReplyTo,
  references: inReplyTo ? [inReplyTo] : [],
  from,
  fromName: null,
  replyTo: from,
  to: ["me@mail.example"],
  cc: [],
  subject,
  date: hoursAgo(5),
  text,
  attachments: [],
  account: null,
  bounce,
});

// M58-T9: the Newsletter App: links collected over the week, the ones you pick written up on Friday, one email per
// subscriber approved as a batch, a reply "unsubscribe" keeping its sender out of later issues
describe("examples/apps/newsletter.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/newsletter.yaml");
  const definition = readAppSource(appSource);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let inbox: ReturnType<typeof email>[];
  let fetched: { url: string; ownHost: boolean }[];
  let write: Counting;
  let send: Counting;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    const app = await db.client.app.create({ data: { userId, name: "Newsletter", acronym: acronymFromTitle("Newsletter")! } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: appSource } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
    appId = app.appId;
    for (const [email, name] of [["ana@mail.example", "Ana"], ["bo@mail.example", "Bo"], ["cy@mail.example", "Cy"]]) {
      await saveRow(db.client, appId, "subscriber", { key: email, value: { email }, mine: { name } });
    }
    for (const [url, name, paused] of [
      ["https://github.blog/feed/", "GitHub blog", false],
      ["https://broken.example/feed", "Broken", false],
      ["https://quiet.example/feed", "Quiet", true],
    ] as const) {
      await saveRow(db.client, appId, "feed", { key: url, value: { url }, mine: { name, paused } });
    }
    fetched = [];
    inbox = [
      email(1, "me@mail.example", "Fwd: A good read on queues #link", "---------- Forwarded message ---------\nSee https://blog.example/queues for the details."),
      email(2, "shop@mail.example", "Weekly deals", "Deals at https://shop.example/deals"),
      email(3, "bo@mail.example", "Re: Weekly links · 2026-11-13", "Unsubscribe please\n\n> To stop, reply to this email with the word unsubscribe.", "<issue@mail.example>"),
      email(4, "cy@mail.example", "Re: Weekly links · 2026-11-13", "Loved it, thanks!\n\n> To stop, reply to this email with the word unsubscribe.", "<issue@mail.example>"),
      // M59-T7: a mail app's Unsubscribe button (a new email, its subject the List-Unsubscribe address's), and reports.
      email(5, "dee@mail.example", "unsubscribe", ""),
      email(6, "mailer-daemon@mx.example", "Undelivered Mail Returned to Sender", "Your message could not be delivered.", null, { recipient: "gone@mail.example", status: "5.1.1", permanent: true }),
      email(7, "mailer-daemon@mx.example", "Delayed Mail (still being retried)", "Still trying.", null, { recipient: "slow@mail.example", status: "4.4.7", permanent: false }),
    ];
    write = new Counting("llm.generate", () => ({ text: "Two good reads this week.\n\nQueues\nhttps://blog.example/queues" }));
    send = new Counting("email.send", (input) => ({ messageId: `<sent-${send.calls.length}@mail.example>`, accepted: [input.to], from: "me@mail.example" }));
    runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([
        new ReadStep(db.client),
        new SaveStep(db.client),
        new MapStep(),
        new DedupeStep(db.client),
        new Counting("email.fetch", () => ({ messages: inbox })),
        // M59-T6: each of your Feeds read on its own, as its url; a broken one fails alone.
        {
          type: "http.fetch",
          execute: (input: Record<string, unknown>, context: StepContext) => {
            fetched.push({ url: input.url as string, ownHost: context.ownHost === true });
            if (input.url === "https://broken.example/feed") return Promise.reject(new Error("https://broken.example/feed answered 500"));
            return Promise.resolve({
              items: [
                { title: "Release radar", url: "https://github.blog/radar", published: hoursAgo(30), summary: "What shipped.", id: "1", source: "github.blog" },
                { title: "Old news", url: "https://github.blog/old", published: hoursAgo(24 * 20), summary: "Old.", id: "2", source: "github.blog" },
              ],
              json: null,
              text: "",
              documents: [],
            });
          },
        },
        write,
        send,
      ]),
    );
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const rows = async (type: string) =>
    Object.fromEntries(
      (await readItems(db.client, appId, type)).map((r) => [r.key, { stage: r.stage, ...entityItem(r.value, r.mine) }]),
    );
  const start = async (pipeline: string) => {
    const versionId = await createVersion(db.client, userId, exampleYaml(`${pipeline}.yaml`), compiler, { app: definition });
    await bindSlots(db.client, versionId, {}, { title: "Weekly links", list_address: "news@mail.example" });
    return runner.start(versionId, { trigger: "schedule", triggerData: {} });
  };
  /** Each gate as the inbox decides it: the review picks `pick` (by url); an email is approved unless `hold` says no. */
  const decide = async (runId: string, pick: string[] = [], hold: (to: string) => boolean = () => false) => {
    for (let status = await runner.advance(runId); status !== "DONE"; status = await runner.advance(runId)) {
      if (status === "FAILED") {
        const failed = await db.client.step.findMany({ where: { runId, error: { not: null } }, select: { stepKey: true, error: true } });
        throw new Error(failed.map((f) => `${f.stepKey}: ${f.error}`).join("\n"));
      }
      expect(status).toBe("WAITING_FOR_USER");
      for (const p of await db.client.proposal.findMany({ where: { runId, status: "PENDING_REVIEW" } })) {
        const offered = p.originalPayload as { items?: { url: string }[]; to?: string };
        const payload = (p.stepKey === "pick" ? { items: offered.items!.filter((i) => pick.includes(i.url)) } : offered) as Prisma.InputJsonValue;
        const status = p.stepKey !== "pick" && hold(offered.to!) ? "REJECTED" : "APPROVED";
        await db.client.proposal.update({ where: { proposalId: p.proposalId }, data: { status, finalPayload: payload, payloadHash: payloadHash(payload) } });
      }
    }
  };
  const link = async (url: string, title: string, note?: string) =>
    createRow(db.client, {
      data: { appId, typeId: await typeIdOf(db.client, appId, "link"), key: url, value: { url, title, source: "email", found: hoursAgo(10) }, mine: note ? { note } : {}, stage: "new" },
    });

  it("collects the links you forward with #link and the feeds' items of the week; a reply saying unsubscribe is kept; nothing twice", async () => {
    await decide(await start("collect_links"));
    expect(await rows("link")).toEqual({
      "https://blog.example/queues": expect.objectContaining({ stage: "new", title: "A good read on queues", source: "email" }) as unknown,
      "https://github.blog/radar": expect.objectContaining({ stage: "new", title: "Release radar", source: "github.blog" }) as unknown,
    });
    expect(Object.keys(await rows("unsubscribed")).sort()).toEqual(["bo@mail.example", "dee@mail.example"]);
    // M59-T7: an address the server said doesn't exist; a delay isn't one.
    expect(await rows("bounced")).toEqual({ "gone@mail.example": expect.objectContaining({ email: "gone@mail.example", status: "5.1.1" }) as unknown });
    // M59-T6: your Feeds, not the paused one, each read on its own host (you typed it): no allowedDomains needed.
    expect(fetched).toEqual([
      { url: "https://broken.example/feed", ownHost: true },
      { url: "https://github.blog/feed/", ownHost: true },
    ]);

    await decide(await start("collect_links"));
    expect(Object.keys(await rows("link"))).toHaveLength(2);
  });

  it("the links you pick written up with your notes, one email to each subscriber but the unsubscribed; sent, the Issue and Links move on", async () => {
    await link("https://blog.example/queues", "Queues", "The best intro to queues I've read.");
    await link("https://blog.example/caches", "Caches");
    await link("https://blog.example/meh", "Meh");
    await saveRow(db.client, appId, "unsubscribed", { key: "bo@mail.example", value: { email: "bo@mail.example" } });
    // M59-T7: a Subscriber whose address bounced isn't sent to.
    await saveRow(db.client, appId, "subscriber", { key: "dee@mail.example", value: { email: "dee@mail.example" }, mine: { name: "Dee" } });
    await saveRow(db.client, appId, "bounced", { key: "dee@mail.example", value: { email: "dee@mail.example", status: "5.1.1" } });

    await decide(await start("newsletter_issue"), ["https://blog.example/queues", "https://blog.example/caches"]);
    expect(write.calls).toHaveLength(1);
    const context = write.calls[0].context as { newsletter: string; links: { url: string; note?: string }[] };
    expect(context.newsletter).toBe("Weekly links");
    expect(context.links.map((l) => l.url).sort()).toEqual(["https://blog.example/caches", "https://blog.example/queues"]);
    expect(context.links.find((l) => l.url.endsWith("queues"))?.note).toBe("The best intro to queues I've read.");

    expect(send.calls.map((c) => c.to)).toEqual(["ana@mail.example", "cy@mail.example"]);
    const day = new Date().toISOString().slice(0, 10);
    expect(send.calls[0]).toMatchObject({ subject: `Weekly links · ${day}` });
    expect(send.calls[0].body).toMatch(/^Hello Ana,\n\nTwo good reads/);
    expect(send.calls[0].body).toMatch(/To stop, reply to this email with the word unsubscribe\.$/);
    // M59-T7: the mail app's own Unsubscribe button emails the list's address.
    expect(send.calls[0].listUnsubscribe).toBe("mailto:news@mail.example?subject=unsubscribe");

    expect(await rows("issue")).toEqual({ [day]: expect.objectContaining({ stage: "sent", recipients: 2, links: 2, title: `Weekly links · ${day}` }) as unknown });
    const links = await rows("link");
    expect(links["https://blog.example/queues"]).toMatchObject({ stage: "used", issue: day, note: "The best intro to queues I've read." });
    expect(links["https://blog.example/caches"]).toMatchObject({ stage: "used", issue: day });
    expect(links["https://blog.example/meh"]).toMatchObject({ stage: "skipped" });
  });

  it("every email turned down: nothing sent, the Issue stays drafted and the Links new", async () => {
    await link("https://blog.example/queues", "Queues");
    await decide(await start("newsletter_issue"), ["https://blog.example/queues"], () => true);
    expect(send.calls).toEqual([]);
    expect(Object.values(await rows("issue"))).toEqual([expect.objectContaining({ stage: "drafted" })]);
    expect(await rows("link")).toMatchObject({ "https://blog.example/queues": { stage: "new" } });
  });

  it("no new links: nothing written or sent", async () => {
    await decide(await start("newsletter_issue"));
    expect(write.calls).toEqual([]);
    expect(send.calls).toEqual([]);
    expect(await rows("issue")).toEqual({});
  });

  // M59-T7: a long list goes at the pace the pipeline allows, 100 an hour, the run waiting between
  it("250 subscribers: 100 sent, the run waits for the next hour, and so on until all have it", async () => {
    for (let i = 4; i <= 250; i++) {
      const address = `reader${String(i).padStart(3, "0")}@mail.example`;
      await saveRow(db.client, appId, "subscriber", { key: address, value: { email: address }, mine: { name: `Reader ${i}` } });
    }
    await link("https://blog.example/queues", "Queues");
    const runId = await start("newsletter_issue");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    const approveAll = async () => {
      for (const p of await db.client.proposal.findMany({ where: { runId, status: "PENDING_REVIEW" } })) {
        const payload = p.originalPayload as Prisma.InputJsonValue;
        await db.client.proposal.update({ where: { proposalId: p.proposalId }, data: { status: "APPROVED", finalPayload: payload, payloadHash: payloadHash(payload) } });
      }
    };
    await approveAll(); // the pick
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    expect(await db.client.proposal.count({ where: { runId, stepKey: "send" } })).toBe(250);
    await approveAll(); // the batch
    /** An hour later: the sends so far leave the window. */
    const hourLater = () => db.client.step.updateMany({ where: { runId, stepKey: "send" }, data: { startedAt: new Date(Date.now() - 3_600_000 - 1000) } });

    expect(await runner.advance(runId)).toBe("QUEUED");
    expect(send.calls).toHaveLength(100);
    const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
    expect(run.summary).toMatch(/Rate limit of email.send reached/);
    expect(run.resumeAt!.getTime() - Date.now()).toBeGreaterThan(3_500_000);
    await hourLater();
    expect(await runner.advance(runId)).toBe("QUEUED");
    expect(send.calls).toHaveLength(200);
    await hourLater();
    expect(await runner.advance(runId)).toBe("DONE");
    expect(new Set(send.calls.map((c) => c.to)).size).toBe(250);
    const day = new Date().toISOString().slice(0, 10);
    expect((await rows("issue"))[day]).toMatchObject({ stage: "sent", recipients: 250 });
  });
});
