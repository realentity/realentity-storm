import {
  applyProposal,
  createPrismaConnection,
  markWrong,
  mergeTopics,
  settleFact,
  snapshot,
  splitTopic,
  topics,
  undoChange,
  type FactProposal,
  type Prisma,
  type PrismaConnection,
  type TopicFactStatus,
} from "@realentity/storm-db";

// M74-T9e: a topic's facts are changed (topic-memory: the user's changes, an approved proposal, a split or merge, an
// undo) only among the user's own. Another user's fact or passage that points at the user's, or sits in their topic,
// is never read into a change, nor changed by it.
describe("topic facts: a change reads and writes only the user's own (M74)", () => {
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

  const topic = async (owner: { userId: string }, name: string) => (await topics.create(db.client, owner, { name })).topicId;
  /** A fact as a test puts it there: another user's may sit in the user's topic, or point at the user's fact. */
  async function fact(
    owner: { userId: string },
    topicId: string,
    about: string,
    statement: string,
    more: { status?: TopicFactStatus; supersededById?: string; sourceId?: string; day?: number; label?: string } = {},
  ): Promise<string> {
    const row = await db.client.topicFact.create({
      data: {
        userId: owner.userId,
        topicId,
        about,
        statement,
        source: "EMAIL",
        sourceId: more.sourceId ?? null,
        sourceLabel: more.label ?? "Maria: Kickoff",
        sourceDate: new Date(Date.UTC(2026, 0, more.day ?? 1)),
        status: more.status ?? "CURRENT",
        supersededById: more.supersededById ?? null,
      },
    });
    return row.topicFactId;
  }
  const row = (topicFactId: string) => db.client.topicFact.findUniqueOrThrow({ where: { topicFactId } });
  const state = async (topicFactId: string) => {
    const f = await row(topicFactId);
    return { topicId: f.topicId, statement: f.statement, status: f.status, supersededById: f.supersededById };
  };
  const proposal = (topicId: string, more: Partial<FactProposal>): FactProposal => ({
    topicId,
    kind: "new",
    about: "Launch",
    statement: "March",
    quote: "in March",
    replaces: null,
    source: { kind: "email", messageId: "<m1@example.com>", from: "Maria", subject: "Kickoff", date: "2026-02-01T00:00:00Z" },
    title: "Acme: Launch: March",
    ...more,
  });

  it("another user's fact is none to change: not found, left as it is", async () => {
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch", "April");
    await expect(markWrong(db.client, mine.userId, other)).rejects.toMatchObject({ code: "not_found" });
    await expect(settleFact(db.client, mine.userId, other)).rejects.toMatchObject({ code: "not_found" });
    expect(await state(other)).toMatchObject({ statement: "April", status: "CURRENT" });
  });

  it("wrong: only the user's facts it had superseded are current again", async () => {
    const acme = await topic(mine, "Acme");
    const theirsTopic = await topic(theirs, "Acme");
    const wrong = await fact(mine, acme, "Launch", "March", { day: 5 });
    const replaced = await fact(mine, acme, "Launch", "February", { status: "SUPERSEDED", supersededById: wrong, day: 3 });
    const byNone = await fact(mine, acme, "Launch", "January", { status: "SUPERSEDED", day: 2 });
    const wrongBefore = await fact(mine, acme, "Launch", "December", { status: "WRONG", supersededById: wrong, day: 1 });
    const other = await fact(theirs, theirsTopic, "Launch", "April", { status: "SUPERSEDED", supersededById: wrong });

    await markWrong(db.client, mine.userId, wrong);
    expect(await state(wrong)).toMatchObject({ status: "WRONG", supersededById: null });
    expect(await state(replaced)).toMatchObject({ status: "CURRENT", supersededById: null });
    expect(await state(byNone)).toMatchObject({ status: "SUPERSEDED" });
    expect(await state(wrongBefore)).toMatchObject({ status: "WRONG", supersededById: wrong });
    expect(await state(other)).toMatchObject({ status: "SUPERSEDED", supersededById: wrong });
  });

  it("which holds: only the user's facts in dispute about it in its topic are superseded", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const holds = await fact(mine, acme, "Launch", "March", { status: "DISPUTED" });
    const disputed = await fact(mine, acme, "launch ", "April", { status: "DISPUTED" });
    const current = await fact(mine, acme, "Launch", "May");
    const elsewhere = await fact(mine, beta, "Launch", "June", { status: "DISPUTED" });
    const other = await fact(theirs, acme, "Launch", "July", { status: "DISPUTED" });

    await settleFact(db.client, mine.userId, holds);
    expect(await state(holds)).toMatchObject({ status: "CURRENT", supersededById: null });
    expect(await state(disputed)).toMatchObject({ status: "SUPERSEDED", supersededById: holds });
    expect(await state(current)).toMatchObject({ status: "CURRENT", supersededById: null });
    expect(await state(elsewhere)).toMatchObject({ status: "DISPUTED", supersededById: null });
    expect(await state(other)).toMatchObject({ status: "DISPUTED", supersededById: null });
  });

  it("undo: another user's fact a change names is not the user's (a conflict, left as it is)", async () => {
    const acme = await topic(mine, "Acme");
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch", "April");
    const now = snapshot(await row(other));
    const { topicChangeId } = await db.client.topicChange.create({
      data: {
        userId: mine.userId,
        topicId: acme,
        kind: "EDIT",
        summary: "Edited",
        facts: [{ topicFactId: other, before: { ...now, topicId: acme, statement: "March" }, after: now }] as unknown as Prisma.InputJsonValue,
      },
    });
    await expect(undoChange(db.client, mine.userId, topicChangeId)).rejects.toMatchObject({ code: "conflict" });
    expect(await state(other)).toMatchObject({ statement: "April", status: "CURRENT" });
    expect((await db.client.topicChange.findUniqueOrThrow({ where: { topicChangeId } })).undoneAt).toBeNull();
  });

  it("undo: a fact the change made goes, though another user's points at it", async () => {
    const acme = await topic(mine, "Acme");
    const made = await fact(mine, acme, "Launch", "March");
    const { topicChangeId } = await db.client.topicChange.create({
      data: { userId: mine.userId, topicId: acme, kind: "ADD", summary: "Added", facts: [{ topicFactId: made, before: null, after: snapshot(await row(made)) }] as unknown as Prisma.InputJsonValue },
    });
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch", "April", { status: "SUPERSEDED", supersededById: made });
    await undoChange(db.client, mine.userId, topicChangeId);
    expect(await topics.facts.tryGet(db.client, mine, made)).toBeNull();
    expect(await state(other)).toMatchObject({ statement: "April", status: "SUPERSEDED" });
  });

  it("split: only the user's facts of the topic and the passages of its sources move", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const moving = await fact(mine, acme, "Launch", "March");
    const elsewhere = await fact(mine, beta, "Budget", "10k");
    const wrong = await fact(mine, acme, "Scope", "small", { status: "WRONG" });
    const other = await fact(theirs, acme, "Launch", "April");
    const src = await topics.sources.create(db.client, mine, { topicId: acme, kind: "GITHUB", location: "acme/specs" });
    const passage = (owner: { userId: string }) =>
      db.client.topicPassage.create({
        data: { userId: owner.userId, topicId: acme, topicSourceId: src.topicSourceId, path: "a.md", ref: "abc1234", refDate: new Date(), ordinal: 0, text: "x" },
      });
    const own = await passage(mine);
    const theirsPassage = await passage(theirs);

    const made = await splitTopic(db.client, mine.userId, acme, {
      name: "Acme launch",
      description: "",
      facts: [moving, elsewhere, wrong, other],
      directions: [],
      sources: [src.topicSourceId],
      links: [],
    });
    expect(await state(moving)).toMatchObject({ topicId: made.topicId });
    expect(await state(elsewhere)).toMatchObject({ topicId: beta });
    expect(await state(wrong)).toMatchObject({ topicId: acme });
    expect(await state(other)).toMatchObject({ topicId: acme, statement: "April" });
    const passageTopic = async (id: string) => (await db.client.topicPassage.findUniqueOrThrow({ where: { topicPassageId: id } })).topicId;
    expect(await passageTopic(own.topicPassageId)).toBe(made.topicId);
    expect(await passageTopic(theirsPassage.topicPassageId)).toBe(acme);
  });

  it("merge: only the user's facts are merged and weighed against each other", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const moving = await fact(mine, beta, "Launch", "March");
    const wrong = await fact(mine, beta, "Scope", "small", { status: "WRONG" });
    // History: never weighed against.
    const history = await fact(mine, acme, "Launch", "February", { status: "SUPERSEDED" });
    const otherInto = await fact(theirs, acme, "Launch", "April");
    const otherFrom = await fact(theirs, beta, "Budget", "10k");

    expect(await mergeTopics(db.client, mine.userId, beta, acme)).toEqual({ disputed: 0 });
    expect(await state(moving)).toMatchObject({ topicId: acme, status: "CURRENT" });
    expect(await state(wrong)).toMatchObject({ topicId: beta, status: "WRONG" });
    expect(await state(history)).toMatchObject({ topicId: acme, status: "SUPERSEDED" });
    expect(await state(otherInto)).toMatchObject({ topicId: acme, status: "CURRENT" });
    expect(await state(otherFrom)).toMatchObject({ topicId: beta, status: "CURRENT" });
  });

  it("apply: only the user's fact from this source, in this topic, said wrong stops it", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    await fact(theirs, acme, "Launch", "April", { status: "WRONG", sourceId: "<m1@example.com>" });
    await fact(mine, acme, "Launch", "April", { status: "WRONG", sourceId: "<m2@example.com>" });
    await fact(mine, beta, "Launch", "April", { status: "WRONG", sourceId: "<m1@example.com>" });
    expect(await applyProposal(db.client, mine.userId, proposal(acme, {}), null)).toMatchObject({ applied: true });
    await fact(mine, acme, "Budget", "5k", { status: "WRONG", sourceId: "<m1@example.com>" });
    expect(await applyProposal(db.client, mine.userId, proposal(acme, { about: "Budget", statement: "10k" }), null)).toEqual({
      applied: false,
      reason: "you said this source was wrong about it",
    });
  });

  it("apply: the fact it names in another topic is none; it follows what superseded the one it names; history is no target", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const elsewhere = await fact(mine, beta, "Launch", "April");
    expect(await applyProposal(db.client, mine.userId, proposal(acme, { kind: "change", replaces: { topicFactId: elsewhere } }), null)).toMatchObject({
      applied: true,
    });
    expect(await state(elsewhere)).toMatchObject({ topicId: beta, status: "CURRENT" });

    const now = await fact(mine, acme, "Owner", "Ivan", { day: 3 });
    const named = await fact(mine, acme, "Lead", "Petar", { status: "SUPERSEDED", supersededById: now, day: 2 });
    const outcome = await applyProposal(
      db.client,
      mine.userId,
      proposal(acme, { kind: "change", about: "Lead", statement: "Maria", replaces: { topicFactId: named } }),
      null,
    );
    expect(outcome).toMatchObject({ applied: true });
    expect(await state(now)).toMatchObject({ status: "SUPERSEDED", supersededById: outcome.applied ? outcome.topicFactId : "" });

    await fact(mine, acme, "Region", "EU", { status: "SUPERSEDED" });
    expect(await applyProposal(db.client, mine.userId, proposal(acme, { about: "Region", statement: "EU" }), null)).toMatchObject({
      applied: true,
    });
  });

  it("apply: what a proposal replaces is the user's own fact, never another user's", async () => {
    const acme = await topic(mine, "Acme");
    const other = await fact(theirs, acme, "Launch", "April");
    // Named: another user's is none, nor is the one the user's was superseded by.
    const outcome = await applyProposal(db.client, mine.userId, proposal(acme, { kind: "change", replaces: { topicFactId: other } }), null);
    expect(outcome).toMatchObject({ applied: true });
    const mineSuperseded = await fact(mine, acme, "Budget", "5k", { status: "SUPERSEDED", supersededById: other });
    const hop = await applyProposal(
      db.client,
      mine.userId,
      proposal(acme, { kind: "change", about: "Budget", statement: "10k", replaces: { topicFactId: mineSuperseded } }),
      null,
    );
    expect(hop).toMatchObject({ applied: true });
    expect(await state(other)).toMatchObject({ statement: "April", status: "CURRENT" });
    const created = await topics.facts.list(db.client, mine, { where: { topicId: acme, status: "CURRENT" }, orderBy: { about: "asc" } });
    expect(created.map((f) => [f.about, f.statement])).toEqual([
      ["Budget", "10k"],
      ["Launch", "March"],
    ]);
  });

  it("tidy: the facts it names only of its topic; merged, labelled oldest first and dated by the newest", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const newer = await fact(mine, acme, "Launch", "March", { day: 5, label: "Newer" });
    const older = await fact(mine, acme, "Launch date", "March", { day: 1, label: "Older" });
    const elsewhere = await fact(mine, beta, "Launch", "March");
    const tidy = (ids: string[]) =>
      applyProposal(
        db.client,
        mine.userId,
        proposal(acme, {
          kind: "merge",
          merges: ids.map((topicFactId) => ({ topicFactId, statement: "March" })),
          source: { kind: "tidy", messageId: "tidy", from: "", subject: "", date: "2026-02-01T00:00:00Z" },
        }),
        null,
      );
    expect(await tidy([newer, elsewhere])).toEqual({ applied: false, reason: "a fact it tidies has changed since" });
    expect(await state(elsewhere)).toMatchObject({ status: "CURRENT" });
    const merged = await tidy([newer, older]);
    expect(merged).toMatchObject({ applied: true });
    const made = await row(merged.applied ? merged.topicFactId : "");
    expect(made).toMatchObject({ sourceLabel: "you, merging 2 facts (Older; Newer)", sourceDate: new Date(Date.UTC(2026, 0, 5)) });
  });

  it("tidy: a merge naming another user's fact is not applied, and changes nothing", async () => {
    const acme = await topic(mine, "Acme");
    const own = await fact(mine, acme, "Launch", "March");
    const other = await fact(theirs, acme, "Launch date", "March");
    const outcome = await applyProposal(
      db.client,
      mine.userId,
      proposal(acme, {
        kind: "merge",
        merges: [
          { topicFactId: own, statement: "March" },
          { topicFactId: other, statement: "March" },
        ],
        source: { kind: "tidy", messageId: "tidy", from: "", subject: "", date: "2026-02-01T00:00:00Z" },
      }),
      null,
    );
    expect(outcome).toEqual({ applied: false, reason: "a fact it tidies has changed since" });
    expect(await state(own)).toMatchObject({ status: "CURRENT" });
    expect(await state(other)).toMatchObject({ status: "CURRENT" });
  });
});
