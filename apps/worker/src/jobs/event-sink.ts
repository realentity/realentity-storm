import { database, type PrismaClient } from "@realentity/storm-db";
import { publishEvent } from "@realentity/storm-queue";
import { Logger } from "@nestjs/common";
import { type EventSink } from "../runner/pipeline-runner";

/**
 * The worker's events for the web app (docs/design.md §4), published with pg_notify (`database.notify`, M74-T9d) for
 * the api to forward. Never throws: an event is only a refresh hint, so a failed publish is logged.
 */
export function eventSink(prisma: PrismaClient, logger = new Logger("Events")): EventSink {
  return (userId, event) =>
    publishEvent((channel, payload) => database.notify(prisma, channel, payload), userId, event).catch((error: Error) =>
      logger.warn(`Event not published: ${error.message}`),
    );
}
