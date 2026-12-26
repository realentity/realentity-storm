import { createPrismaConnection, topics, type PrismaConnection, type TopicFactStatus } from "@realentity/storm-db";
import { emptyUsage, type Embeddings } from "@realentity/storm-llm";
import { type EmailMessage } from "@realentity/storm-steps";
import { topicMemory } from "../src/steps/topic-context";
import { topicCards } from "../src/steps/topic-memory-steps";

/** Embeddings that only count their calls. */
class CountingEmbeddings implements Embeddings {
  readonly model = "m1";
  calls = 0;
  embed(texts: string[]) {
    this.calls++;
    return Promise.resolve({ vectors: texts.map(() => new Array<number>(1024).fill(0.5)), usage: emptyUsage() });
  }
}

const email = (): EmailMessage => ({
  uid: 1,
  messageId: "<r1@client.example>",
  threadId: "<r1@client.example>",
  inReplyTo: null,
  references: [],
  from: "maria@client.example",
  fromName: "Maria",
  replyTo: "maria@client.example",
  to: ["me@storm.test"],
  cc: [],
  subject: "When do we launch?",
  date: "2026-11-20T09:00:00.000Z",
  text: "When is the launch?",
  attachments: [],
});

// M74-T9e: what the worker reads of a topic's facts and passages (topic.extract's cards, a draft's memory) is the
// user's own: another user's fact or passage in their topic is never read; the filters, order and limits are kept.
describe("a topic's facts and passages as the worker reads them: only the user's (M74)", () => {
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
    await db.client.user.deleteMany({ where: { userId: { in: [mine.userId, theirs.userId] } } });
  });

  afterAll(async () => {
    await db.close();
  });

  const topic = (owner: { userId: string }, name: string) => topics.create(db.client, owner, { name, description: "" });
  const fact = (
    owner: { userId: string },
    topicId: string,
    about: string,
    statement: string,
    more: { status?: TopicFactStatus; day?: number; updated?: number } = {},
  ) =>
    db.client.topicFact.create({
      data: {
        userId: owner.userId,
        topicId,
        about,
        statement,
        source: "EMAIL",
        sourceLabel: "Maria: Kickoff",
        sourceDate: new Date(Date.UTC(2026, 0, more.day ?? 1)),
        status: more.status ?? "CURRENT",
        ...(more.updated ? { dateUpdated: new Date(Date.UTC(2026, 1, more.updated)) } : {}),
      },
    });

  it("topic.extract's cards: the user's current and disputed facts by what they are about, newest first, at most 60", async () => {
    const acme = await topic(mine, "Acme");
    await fact(mine, acme.topicId, "Launch", "February", { day: 1 });
    await fact(mine, acme.topicId, "Launch", "March", { day: 5, status: "DISPUTED" });
    await fact(mine, acme.topicId, "Budget", "10k", { day: 3 });
    await fact(mine, acme.topicId, "Launch", "January", { status: "SUPERSEDED" });
    await fact(mine, acme.topicId, "Scope", "small", { status: "WRONG" });
    await fact(theirs, acme.topicId, "Audit", "theirs");
    const card = (await topicCards(db.client, mine.userId, [acme])).get(acme.topicId)!;
    expect(card.facts.map((f) => `${f.about}: ${f.statement}`)).toEqual(["Budget: 10k", "Launch: March", "Launch: February"]);

    // More than fit: the first 60 by what they are about.
    await db.client.topicFact.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        userId: mine.userId,
        topicId: acme.topicId,
        about: `Note ${String(i).padStart(2, "0")}`,
        statement: "x",
        source: "USER" as const,
        sourceLabel: "you",
        sourceDate: new Date(),
      })),
    });
    const full = (await topicCards(db.client, mine.userId, [acme])).get(acme.topicId)!;
    expect(full.facts).toHaveLength(60);
    expect(full.facts.at(-1)?.about).toBe("Note 56");
  });

  it("topic.extract's cards: the latest ten of the user's facts said wrong", async () => {
    const acme = await topic(mine, "Acme");
    for (let i = 1; i <= 11; i++) await fact(mine, acme.topicId, `Wrong ${String(i).padStart(2, "0")}`, "x", { status: "WRONG", updated: i });
    await fact(mine, acme.topicId, "Current", "x", { updated: 20 });
    await fact(theirs, acme.topicId, "Theirs", "x", { status: "WRONG", updated: 21 });
    const card = (await topicCards(db.client, mine.userId, [acme])).get(acme.topicId)!;
    expect(card.wrong.map((f) => f.about)).toEqual(Array.from({ length: 10 }, (_, i) => `Wrong ${String(11 - i).padStart(2, "0")}`));
  });

  it("a draft's memory: the user's current facts only; the email embedded only for the user's passages of its topics of the model", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    await fact(mine, acme.topicId, "Launch", "March");
    await fact(theirs, acme.topicId, "Audit", "theirs, in the user's topic");
    const passage = (owner: { userId: string }, topicId: string, topicSourceId: string, model: string) =>
      db.client.topicPassage.create({
        data: { userId: owner.userId, topicId, topicSourceId, path: "a.md", ref: "abc1234", refDate: new Date(), ordinal: 0, text: "launch", embeddingModel: model },
      });
    const src = await topics.sources.create(db.client, mine, { topicId: acme.topicId, kind: "GITHUB", location: "acme/specs" });
    const betaSrc = await topics.sources.create(db.client, mine, { topicId: beta.topicId, kind: "GITHUB", location: "beta/specs" });
    // Passages with vectors, none of them the user's of this topic and model.
    await passage(mine, acme.topicId, src.topicSourceId, "old-model");
    await passage(mine, beta.topicId, betaSrc.topicSourceId, "m1");
    await passage(theirs, acme.topicId, src.topicSourceId, "m1");

    const embeddings = new CountingEmbeddings();
    const memory = await topicMemory(db.client, { userId: mine.userId }, email(), acme.acronym, { embeddings });
    expect(memory.block).toContain("Launch: March");
    expect(memory.block).not.toContain("theirs");
    expect(embeddings.calls).toBe(0);

    await passage(mine, acme.topicId, src.topicSourceId, "m1");
    await topicMemory(db.client, { userId: mine.userId }, email(), acme.acronym, { embeddings });
    expect(embeddings.calls).toBe(1);
  });
});
