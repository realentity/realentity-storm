import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { ModelRouter } from "@realentity/storm-llm";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { NO_ATTENTION, type StepContext, type StepExecutor } from "../src/runner/step-executor";
import { TopicExtractStep } from "../src/steps/topic-memory-steps";
import { DriveChangesStep, GitChangesStep } from "../src/steps/topic-source-steps";
import { TopicMatchStep } from "../src/steps/topic-steps";

const router = new ModelRouter(() => Promise.resolve(null));

// M74-T6a2: each step that names topics takes them by the ids its version holds: a topic deleted since stops it, though
// another topic has its acronym now. (topic.tidy and the drafts: topic-tidy.e2e-spec.ts, topic-drafts.e2e-spec.ts.)
describe("the topic steps take the topics their version holds by id", () => {
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.topic.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const context = (topicIds: Record<string, string>): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "s",
    itemIndex: null,
    dryRun: true,
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    topicIds,
  });

  const steps: [string, () => StepExecutor][] = [
    ["topic.match", () => new TopicMatchStep(undefined as never, router, undefined, db.client)],
    ["topic.extract", () => new TopicExtractStep(undefined as never, router, undefined, db.client)],
    ["git.changes", () => new GitChangesStep(db.client, undefined as never)],
    ["drive.changes", () => new DriveChangesStep(db.client, undefined)],
  ];

  it.each(steps)("%s: a topic deleted since stops it, though another has its acronym now", async (_, make) => {
    const held = (await db.client.topic.create({ data: { userId, name: "Orion", acronym: "orion" } })).topicId;
    await db.client.topic.delete({ where: { topicId: held } });
    await db.client.topic.create({ data: { userId, name: "Orion", acronym: "orion" } });
    await expect(make().execute({ topics: ["orion"], messages: [] }, context({ orion: held }))).rejects.toThrow('There is no topic "orion" any more');
  });
});
