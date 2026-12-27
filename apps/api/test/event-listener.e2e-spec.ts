import { createPrismaConnection, database, type PrismaConnection } from "@realentity/storm-db";
import { EVENTS_CHANNEL, EventListener, publishEvent, type UserEvent } from "@realentity/storm-queue";
import { type AppEvent } from "@realentity/storm-shared";
import { createServer, connect as tcp, type Server, type Socket } from "node:net";

const RUN: AppEvent = { type: "run", runId: "r-1", pipelineId: "p-1", status: "RUNNING" };

// M3-T2, M73-T2: what keeps the web app live: the api's LISTEN connection for the events the worker publishes
describe("the event listener", () => {
  let db: PrismaConnection;
  const listeners: EventListener[] = [];

  beforeAll(() => {
    db = createPrismaConnection();
  });

  afterEach(async () => {
    for (const listener of listeners.splice(0)) await listener.stop();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A listener on its own connection, named so the test can find it in pg_stat_activity. */
  function listen(name: string, reconnectMs = 50, connectionString?: string) {
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("application_name", name);
    const events: UserEvent[] = [];
    const errors: Error[] = [];
    const listener = new EventListener({
      connectionString: connectionString ?? url.toString(),
      onEvent: (message) => events.push(message),
      onError: (error) => errors.push(error),
      reconnectMs,
    });
    listeners.push(listener);
    return { listener, events, errors };
  }

  const notify = (channel: string, payload: string) => database.notify(db.client, channel, payload);
  const connections = async (name: string) =>
    Number((await db.client.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = ${name}`)[0].n);
  const drop = (name: string) => db.client.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${name}`;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function eventually(check: () => Promise<void> | void, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await check();
        return;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await pause(25);
      }
    }
  }

  it("passes on its channel's events; another channel's, an empty one and one that isn't JSON don't stop it", async () => {
    const { listener, events, errors } = listen("storm-listener-events");
    await listener.start();
    await notify("another_channel", JSON.stringify({ userId: "u-0", event: RUN }));
    await notify(EVENTS_CHANNEL, "");
    await notify(EVENTS_CHANNEL, "not JSON");
    await publishEvent(notify, "u-1", RUN);
    await eventually(() => expect(events).toEqual([{ userId: "u-1", event: RUN }]));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SyntaxError);
  });

  it("reconnects whenever its connection drops, and goes on passing events on", async () => {
    const { listener, events } = listen("storm-listener-drop");
    await listener.start();
    for (const runId of ["r-after-1", "r-after-2"]) {
      await drop("storm-listener-drop");
      await eventually(async () => expect(await connections("storm-listener-drop")).toBe(0));
      // Published until the new connection listens: what was sent while it was away is lost (events are hints).
      await eventually(async () => {
        await publishEvent(notify, "u-1", { ...RUN, runId });
        expect(events.some((e) => e.event.type === "run" && e.event.runId === runId)).toBe(true);
      });
    }
    await eventually(async () => expect(await connections("storm-listener-drop")).toBe(1));
  });

  it("stopped while it waits to reconnect, it doesn't reconnect", async () => {
    const { listener, errors } = listen("storm-listener-stop", 300);
    await listener.start();
    await drop("storm-listener-stop");
    await eventually(async () => {
      expect(errors.length).toBeGreaterThan(0);
      expect(await connections("storm-listener-stop")).toBe(0);
    });
    await listener.stop();
    // Past the time it would have reconnected: not even for a moment.
    const seen: number[] = [];
    for (let i = 0; i < 20; i++) {
      seen.push(await connections("storm-listener-stop"));
      await pause(25);
    }
    expect(Math.max(...seen)).toBe(0);
  });

  /**
   * Postgres behind a TCP proxy that counts the connections made through it, can drop them all, and can refuse new
   * ones for a while, as a database that went away.
   */
  async function proxied() {
    const target = new URL(process.env.DATABASE_URL!);
    const sockets = new Set<Socket>();
    let made = 0;
    let server: Server | null = null;
    let port = 0;
    const open = () =>
      new Promise<void>((resolve) => {
        server = createServer((socket) => {
          made++;
          const upstream = tcp(Number(target.port || 5432), target.hostname);
          for (const end of [socket, upstream]) {
            sockets.add(end);
            end.on("error", () => undefined);
            end.on("close", () => {
              sockets.delete(end);
              socket.destroy();
              upstream.destroy();
            });
          }
          socket.pipe(upstream).pipe(socket);
        });
        server.listen(port, "127.0.0.1", () => {
          port = (server!.address() as { port: number }).port;
          resolve();
        });
      });
    await open();
    const url = new URL(target);
    url.hostname = "127.0.0.1";
    url.port = String(port);
    return {
      url: url.toString(),
      made: () => made,
      dropAll: () => sockets.forEach((socket) => socket.destroy()),
      // Stops accepting at once (close's callback waits for the open connections).
      refuse: () => {
        server?.close();
        server = null;
      },
      accept: open,
      close: function () {
        this.refuse();
        this.dropAll();
      },
    };
  }

  it("tries again while the database is away, and listens again once it is back", async () => {
    const db2 = await proxied();
    try {
      const { listener, events, errors } = listen("storm-listener-away", 50, db2.url);
      await listener.start();
      db2.refuse();
      db2.dropAll();
      // It keeps trying: each attempt refused, each said.
      await eventually(() => expect(errors.length).toBeGreaterThanOrEqual(3));
      await db2.accept();
      await eventually(async () => {
        await publishEvent(notify, "u-1", RUN);
        expect(events.length).toBeGreaterThan(0);
      });
    } finally {
      db2.close();
    }
  });

  it("stopped while it waits to reconnect, it makes no attempt at all", async () => {
    const db2 = await proxied();
    try {
      const { listener, errors } = listen("storm-listener-wait", 300, db2.url);
      await listener.start();
      expect(db2.made()).toBe(1);
      db2.dropAll();
      await eventually(() => expect(errors.length).toBeGreaterThan(0));
      await listener.stop();
      await pause(500);
      expect(db2.made()).toBe(1);
    } finally {
      db2.close();
    }
  });

  it("stopped while it connects, it closes the connection as soon as it is made", async () => {
    const { listener, events } = listen("storm-listener-early");
    const starting = listener.start();
    await listener.stop();
    await starting;
    await eventually(async () => expect(await connections("storm-listener-early")).toBe(0));
    await publishEvent(notify, "u-1", RUN);
    await pause(200);
    expect(events).toEqual([]);
  });

  it("a start that can't connect fails, and leaves nothing behind to reconnect", async () => {
    const { listener, errors } = listen("storm-listener-none", 50, "postgresql://storm:storm@127.0.0.1:1/storm");
    await expect(listener.start()).rejects.toThrow();
    await pause(200);
    expect(errors).toEqual([]);
  });
});
