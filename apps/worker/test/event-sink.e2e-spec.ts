import { createPrismaConnection, type PrismaClient, type PrismaConnection } from "@realentity/storm-db";
import { EventListener, type UserEvent } from "@realentity/storm-queue";
import { type AppEvent } from "@realentity/storm-shared";
import { type Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { eventSink } from "../src/jobs/event-sink";

// M74-T9d: the worker's events go out with pg_notify through `database.notify`, on the events' channel, for the api to
// forward; one that can't be published is logged, never thrown.
describe("the worker's events", () => {
  let db: PrismaConnection;
  let listener: EventListener;
  let heard: UserEvent[];

  beforeAll(async () => {
    db = createPrismaConnection();
    heard = [];
    listener = new EventListener({ connectionString: process.env.DATABASE_URL!, onEvent: (message) => heard.push(message) });
    await listener.start();
  });

  afterAll(async () => {
    await listener.stop();
    await db.close();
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

  it("are published for their user", async () => {
    const userId = randomUUID();
    const event: AppEvent = { type: "run", runId: "r-1", pipelineId: "p-1", status: "RUNNING" };
    await eventSink(db.client)(userId, event);
    await eventually(() => expect(heard).toEqual([{ userId, event }]));
  });

  it("one that can't be published is logged, not thrown", async () => {
    const down = { $executeRaw: () => Promise.reject(new Error("the database is down")) } as unknown as PrismaClient;
    const warned: string[] = [];
    const logger = { warn: (text: string) => void warned.push(text) } as unknown as Logger;
    await expect(eventSink(down, logger)(randomUUID(), { type: "killSwitch", engaged: true })).resolves.toBeUndefined();
    expect(warned).toEqual(["Event not published: the database is down"]);
  });
});
