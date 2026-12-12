import { AppBusyError, createPrismaConnection, database, lockAppAlone, lockAppShared, lockPipeline, pipelines, type Prisma, type PrismaClient, type PrismaConnection } from "@realentity/storm-db";
import { EVENTS_CHANNEL, EventListener, publishEvent, type UserEvent } from "@realentity/storm-queue";
import { randomUUID } from "node:crypto";
import { holding } from "./support/holding";
import { testsApp } from "./support/in-app";

/** PostgreSQL's lock_not_available, what lock_timeout gives. */
const BUSY = /55P03|lock timeout/;

// M74-T9d, one way in: the database's plumbing goes through `database` (whether it answers, a transaction's advisory
// locks by key and how long one is waited for, pg_notify), and a pipeline's row lock through `pipelines`, the user's only.
describe("the database's plumbing (M74)", () => {
  let db: PrismaConnection;

  beforeAll(async () => {
    db = createPrismaConnection();
  });

  afterAll(async () => {
    await db.close();
  });

  /** In a transaction of its own: whether the advisory lock of this key could be had now (and lets it go at once). */
  const free = async (key: string, shared = false): Promise<boolean> => {
    const [row] = shared
      ? await db.client.$queryRaw<{ got: boolean }[]>`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS got`
      : await db.client.$queryRaw<{ got: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS got`;
    return row.got;
  };
  /** A transaction that waits at most 100 ms for `lock`. */
  const waitingBriefly = (lock: (tx: Prisma.TransactionClient) => Promise<void>) =>
    db.client.$transaction(async (tx) => {
      await database.waitAtMost(tx, 100);
      await lock(tx);
    });

  it("answers, and says so when it doesn't", async () => {
    await expect(database.ping(db.client)).resolves.toBeUndefined();
    const down = { $queryRaw: () => Promise.reject(new Error("the database is down")) } as unknown as PrismaClient;
    await expect(database.ping(down)).rejects.toThrow("the database is down");
  });

  it("waits for a lock as long as asked, in its transaction only", async () => {
    const inside = await db.client.$transaction(async (tx) => {
      await database.waitAtMost(tx, 1234);
      return (await tx.$queryRaw<{ t: string }[]>`SELECT current_setting('lock_timeout') AS t`)[0].t;
    });
    expect(inside).toBe("1234ms");
    const [after] = await db.client.$queryRaw<{ t: string }[]>`SELECT current_setting('lock_timeout') AS t`;
    expect(after.t).not.toBe("1234ms");
  });

  it("a key to itself: no one else has it, alone or shared, until its transaction ends; another key is free", async () => {
    const key = `test:${randomUUID()}`;
    const held = await holding(db.client, (tx) => database.lockAlone(tx, key));
    expect(await free(key)).toBe(false);
    expect(await free(key, true)).toBe(false);
    expect(await free(`test:${randomUUID()}`)).toBe(true);
    await expect(waitingBriefly((tx) => database.lockAlone(tx, key))).rejects.toThrow(BUSY);
    await expect(waitingBriefly((tx) => database.lockShared(tx, key))).rejects.toThrow(BUSY);
    await held.letGo();
    expect(await free(key)).toBe(true);
    await waitingBriefly((tx) => database.lockAlone(tx, key));
  });

  it("a key shared: others share it too, but no one has it alone until it ends", async () => {
    const key = `test:${randomUUID()}`;
    const held = await holding(db.client, (tx) => database.lockShared(tx, key));
    expect(await free(key, true)).toBe(true);
    expect(await free(key)).toBe(false);
    await waitingBriefly((tx) => database.lockShared(tx, key));
    await expect(waitingBriefly((tx) => database.lockAlone(tx, key))).rejects.toThrow(BUSY);
    await held.letGo();
    expect(await free(key)).toBe(true);
  });

  it("an App's lock is the advisory lock of its key, app:<its id>, and a wait too long is AppBusyError", async () => {
    const appId = randomUUID();
    const alone = await holding(db.client, (tx) => lockAppAlone(tx, appId, 5_000));
    expect(await free(`app:${appId}`, true)).toBe(false);
    expect(await free(`app:${randomUUID()}`)).toBe(true);
    await expect(db.client.$transaction((tx) => lockAppShared(tx, appId, 100))).rejects.toThrow(AppBusyError);
    await alone.letGo();
    const shared = await holding(db.client, (tx) => lockAppShared(tx, appId, 5_000));
    expect(await free(`app:${appId}`, true)).toBe(true);
    expect(await free(`app:${appId}`)).toBe(false);
    await expect(db.client.$transaction((tx) => lockAppAlone(tx, appId, 100))).rejects.toThrow(AppBusyError);
    await shared.letGo();
    expect(await free(`app:${appId}`)).toBe(true);
  });

  describe("a pipeline's lock", () => {
    let mine: { userId: string };
    let theirs: { userId: string };
    let pipelineId: string;

    beforeEach(async () => {
      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      mine = { userId: (await db.client.user.create({ data: { email: `mine-${stamp}@storm.test` } })).userId };
      theirs = { userId: (await db.client.user.create({ data: { email: `theirs-${stamp}@storm.test` } })).userId };
      pipelineId = (await db.client.pipeline.create({ data: { userId: mine.userId, name: "Feed", acronym: "feed", appId: (await testsApp(db.client, mine.userId)).appId } })).pipelineId;
    });

    afterEach(async () => {
      await db.client.user.deleteMany({ where: { userId: { in: [mine.userId, theirs.userId] } } });
    });

    it("holds the user's pipeline until its transaction ends; another user's id locks nothing", async () => {
      const held = await holding(db.client, (tx) => pipelines.lock(tx, mine, pipelineId));
      await expect(waitingBriefly((tx) => pipelines.lock(tx, mine, pipelineId))).rejects.toThrow(BUSY);
      await expect(db.client.$transaction((tx) => lockPipeline(tx, mine.userId, pipelineId, 100))).rejects.toThrow(AppBusyError);
      // As another user: not theirs, so nothing to wait for.
      await waitingBriefly((tx) => pipelines.lock(tx, theirs, pipelineId));
      // Another pipeline of the user's isn't held.
      const other = (await db.client.pipeline.create({ data: { userId: mine.userId, name: "Other", acronym: "other", appId: (await testsApp(db.client, mine.userId)).appId } })).pipelineId;
      await waitingBriefly((tx) => pipelines.lock(tx, mine, other));
      // What only refers to it doesn't wait (FOR NO KEY UPDATE).
      await db.client.$transaction(async (tx) => {
        await database.waitAtMost(tx, 100);
        await tx.$queryRaw`SELECT 1 FROM "Pipelines" WHERE "pipelineId" = ${pipelineId}::uuid FOR KEY SHARE`;
      });
      await held.letGo();
      await waitingBriefly((tx) => pipelines.lock(tx, mine, pipelineId));
    });

    it("another user's id holds no one back", async () => {
      const held = await holding(db.client, (tx) => pipelines.lock(tx, theirs, pipelineId));
      await waitingBriefly((tx) => pipelines.lock(tx, mine, pipelineId));
      await held.letGo();
    });
  });

  describe("a notification", () => {
    let listener: EventListener;
    let heard: UserEvent[];

    beforeEach(async () => {
      heard = [];
      listener = new EventListener({ connectionString: process.env.DATABASE_URL!, onEvent: (message) => heard.push(message) });
      await listener.start();
    });

    afterEach(async () => {
      await listener.stop();
    });

    const eventually = async (check: () => void) => {
      for (let tries = 0; ; tries++) {
        try {
          return check();
        } catch (error) {
          if (tries > 100) throw error;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    };
    const message = (userId: string): UserEvent => ({ userId, event: { type: "killSwitch", engaged: true } });

    it("is heard on its channel with its payload, once its transaction ends; another channel's isn't", async () => {
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
      await database.notify(db.client, "storm_elsewhere", JSON.stringify(message(c)));
      await database.notify(db.client, EVENTS_CHANNEL, JSON.stringify(message(a)));
      await eventually(() => expect(heard).toEqual([message(a)]));
      const sent = await holding(db.client, (tx) => database.notify(tx, EVENTS_CHANNEL, JSON.stringify(message(b))));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(heard).toEqual([message(a)]);
      await sent.letGo();
      await eventually(() => expect(heard).toEqual([message(a), message(b)]));
    });

    it("an event is published on the events' channel, for its user", async () => {
      const userId = randomUUID();
      await publishEvent((channel, payload) => database.notify(db.client, channel, payload), userId, { type: "killSwitch", engaged: true });
      await eventually(() => expect(heard).toEqual([{ userId, event: { type: "killSwitch", engaged: true } }]));
    });
  });
});
