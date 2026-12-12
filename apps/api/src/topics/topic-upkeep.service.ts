import { type CompiledDefinition, type TopicUpkeepView } from "@realentity/storm-shared";
import { apps as appResources, pipelines as pipelineResources, topics as topicResources } from "@realentity/storm-db";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { ExamplesService } from "../examples/examples.service";
import { topicCounts } from "./topics.service";

/** The pipelines the Topics page offers (docs/design.md §8.1). */
export type TopicPipelineKind = "upkeep" | "replies" | "tidy";

/** How each is recognized among the Topics App's pipelines (M77), whatever its name. */
const IS: Record<TopicPipelineKind, (definition: CompiledDefinition) => boolean> = {
  // M42: it writes to the topics' memory.
  upkeep: (d) => d.steps.some((s) => s.type === "topic.extract"),
  // M44: it drafts replies to the emails topic.match linked.
  replies: (d) =>
    d.steps.some((s) => s.type === "topic.match") &&
    d.steps.some((s) => s.type === "email.draftReply" && typeof s.forEach === "string" && s.forEach.includes(".linked}}")),
  // M44-T8: it proposes merges and retirements of the topics' facts.
  tidy: (d) => d.steps.some((s) => s.type === "topic.tidy"),
};

/**
 * Topic upkeep (M42), Topic replies (M44) and Topic tidy-up (M44-T8), docs/design.md §8.1: whether a pipeline keeps the
 * topics' memory up to date, answers their email, or tidies their facts, and what is left before it does. Each is a
 * pipeline of the user's in the Topics App (M77: Storm's own), set up from the Topics page (examples/system/topics):
 * edited, copied or deleted like any other; deleted, the card offers it again.
 */
@Injectable()
export class TopicUpkeepService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly examples: ExamplesService,
  ) {}

  async status(userId: string, kind: TopicPipelineKind = "upkeep"): Promise<TopicUpkeepView> {
    const topicsApp = await appResources.system(this.prisma.client, { userId }, "topics");
    const [pipelines, setup, topicsWithDirections, topicsOverRoom] = await Promise.all([
      pipelineResources.list(
        this.prisma.client,
        { userId },
        { where: { appId: topicsApp.appId, currentVersionId: { not: null } }, orderBy: { dateCreated: "desc" } },
      ),
      this.examples.setup(userId),
      topicResources.count(this.prisma.client, { userId }, { status: "ACTIVE", directions: { some: {} } }),
      kind === "tidy" ? this.overRoom(userId) : Promise.resolve(0),
    ]);
    const versions = await pipelineResources.versions.list(
      this.prisma.client,
      { userId },
      {
        where: { pipelineVersionId: { in: pipelines.map((p) => p.currentVersionId!) } },
        select: { pipelineVersionId: true, definition: true },
      },
    );
    const upkeeps = pipelines.filter((p) => {
      const definition = versions.find((v) => v.pipelineVersionId === p.currentVersionId)?.definition as unknown as
        CompiledDefinition | undefined;
      return definition ? IS[kind](definition) : false;
    });
    // An enabled one first: that is the one keeping memory up to date.
    const pipeline = upkeeps.find((p) => p.enabled) ?? upkeeps[0] ?? null;
    const base = {
      email: setup.email,
      emailProblem: setup.emailProblem,
      llm: setup.llm,
      topicsWithDirections,
      topicsOverRoom,
    };
    if (!pipeline) return { pipeline: null, tried: false, lastRun: null, waiting: 0, ...base };

    const ofPipeline = { pipelineVersion: { pipelineId: pipeline.pipelineId } };
    const [lastRun, waiting] = await Promise.all([
      this.prisma.client.run.findFirst({ where: { userId, ...ofPipeline }, orderBy: { startedAt: "desc" } }),
      this.prisma.client.proposal.count({ where: { userId, status: "PENDING_REVIEW", run: ofPipeline } }),
    ]);
    return {
      pipeline: { pipelineId: pipeline.pipelineId, name: pipeline.name, enabled: pipeline.enabled },
      tried: lastRun !== null,
      lastRun: lastRun
        ? { runId: lastRun.runId, status: lastRun.status, dryRun: lastRun.dryRun, finishedAt: lastRun.finishedAt?.toISOString() ?? null }
        : null,
      waiting,
      ...base,
    };
  }

  /** Active topics with more current facts than a draft has room for. */
  private async overRoom(userId: string): Promise<number> {
    const topics = await topicResources.list(
      this.prisma.client,
      { userId },
      { where: { status: "ACTIVE" }, select: { topicId: true, description: true } },
    );
    const counts = await topicCounts(this.prisma, userId, topics);
    return [...counts.values()].filter((c) => c.facts > c.fit).length;
  }
}
