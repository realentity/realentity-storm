import { ANY_OWNER, AppPausedError, outsideRequests, pipelines, type PrismaClient, type RunStatus } from "@realentity/storm-db";
import { type CompiledDefinition } from "@realentity/storm-shared";
import {
  isScheduled,
  MAINTENANCE_SCHEDULE,
  QUEUES,
  REFLECTION_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
  MORNING_BRIEF_SCHEDULE,
  SELF_CHECK_SCHEDULE,
  type JobQueue,
  type LaterJob,
  type LearningJob,
  type ReflectionJob,
  type ReflectionPollJob,
  type RunJob,
  type EventJob,
  type ScheduleTrigger,
  type TopicBackfillJob,
  type TriggerJob,
  type WebhookJob,
} from "@realentity/storm-queue";
import { appFileOrphans, sweepOrphans, type OrphanPlace } from "@realentity/storm-files";
import { Logger } from "@nestjs/common";
import { type ArtifactStore } from "../browser/artifact-store";
import { type SelfCheck } from "../health/self-check";
import { type Learning } from "../learning/learning";
import { type Reflector } from "../learning/reflection";
import { type PipelineRunner } from "../runner/pipeline-runner";
import { settingOf, type Setting } from "../runner/setting";
import { type TakeoverDesk } from "../runner/takeovers";
import { type Triggers } from "../runner/triggers";
import { type TopicBackfills } from "../sources/backfill";
import { type ProposalNotifier } from "./proposal-notifier";
import { type MorningBrief } from "./morning-brief";
import { type WeeklyReview } from "./weekly-review";

/**
 * The schedules pg-boss should hold for the pipelines: the enabled ones whose current version has a schedule trigger,
 * by pipelineId (the schedule's key). Every user's: pg-boss holds one list. M79: the self-check compares them too.
 */
export async function wantedSchedules(prisma: PrismaClient): Promise<Map<string, ScheduleTrigger>> {
  const saved = await pipelines.listCurrent(prisma, ANY_OWNER, { where: { enabled: true } });
  const wanted = new Map<string, ScheduleTrigger>();
  for (const { version } of saved) {
    const trigger = (version.definition as unknown as CompiledDefinition).trigger;
    if (isScheduled(trigger)) wanted.set(version.pipelineId, trigger);
  }
  return wanted;
}

/** M75-T4: how long the outside requests' log keeps a request. */
export const OUTSIDE_REQUEST_DAYS = 30;

export interface ConsumeOptions {
  /** Headless runs advanced at once by this process. Headed runs are always one at a time. */
  concurrency?: number;
  pollingIntervalSeconds?: number;
}

/**
 * What the worker does with each queue (docs/design.md §2.6): advance runs, start scheduled runs, keep pg-boss schedules in
 * line with the enabled pipelines. Everything is idempotent: the runner claims a run before advancing it.
 */
export class JobHandlers {
  private readonly logger = new Logger(JobHandlers.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly runner: PipelineRunner,
    private readonly queue: JobQueue,
    /** docs/design.md §8; the runner's tests leave them out. */
    private readonly learning?: Learning,
    private readonly reflector?: Reflector,
    /** docs/design.md §6: open takeovers lost their page in a restart. */
    private readonly takeovers?: TakeoverDesk,
    /** Run files and how long they are kept (M63: Settings → Runs & browser; 0: forever). */
    private readonly retention?: { artifacts: ArtifactStore; days: Setting<number>; documentsDir?: string },
    /** M12: event and webhook triggers; proposals told on the Storm bot. */
    private readonly more: {
      triggers?: Triggers;
      notifier?: ProposalNotifier;
      review?: WeeklyReview;
      brief?: MorningBrief;
      /** M43-T5: topics' backfills. */
      backfills?: TopicBackfills;
      /** M79: is Storm set up right? */
      selfCheck?: SelfCheck;
    } = {},
  ) {}

  async consume(options: ConsumeOptions = {}): Promise<void> {
    // M73-T6: fetched again at once while there is work (a fetch came back full); pg-boss 12 otherwise waits the
    // interval after every job, one job per 2 s per worker however many wait.
    const work = { batchSize: 1, pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2, burstWhenBatchFull: true };
    const boss = this.queue.boss;
    for (let i = 0; i < (options.concurrency ?? 2); i++) {
      await boss.work<RunJob>(QUEUES.runs, work, async ([job]) => job && this.advance(job.data.runId));
    }
    await boss.work<RunJob>(QUEUES.runsHeaded, work, async ([job]) => job && this.advance(job.data.runId));
    await boss.work<TriggerJob>(QUEUES.trigger, work, async ([job]) => job && this.trigger(job.data.pipelineId));
    await boss.work(QUEUES.syncSchedules, work, () => this.syncSchedules());
    const { learning, reflector } = this;
    if (learning) {
      await boss.work<LearningJob>(QUEUES.learning, work, async ([job]) => job && learning.fromProposal(job.data.proposalId));
    }
    if (reflector) {
      await boss.work<ReflectionJob>(QUEUES.reflection, work, async ([job]) => job && reflector.run(job.data.userId));
      await boss.work<ReflectionPollJob>(QUEUES.reflectionPoll, work, async ([job]) => job && reflector.check(job.data.reflectionId));
      await boss.schedule(QUEUES.reflection, REFLECTION_SCHEDULE.cron, {}, { tz: REFLECTION_SCHEDULE.tz });
    }
    const { triggers, backfills } = this.more;
    if (backfills) {
      await boss.work<TopicBackfillJob>(QUEUES.topicBackfill, work, async ([job]) => job && backfills.step(job.data.topicBackfillId));
    }
    if (triggers) {
      await boss.work<EventJob>(QUEUES.events, work, async ([job]) => job && triggers.fire(job.data));
      await boss.work<WebhookJob>(QUEUES.webhooks, work, async ([job]) => job && triggers.webhook(job.data));
      await boss.work<LaterJob>(QUEUES.later, work, async ([job]) => job && triggers.fireLater(job.data));
    }
    const { review, brief } = this.more;
    if (brief) {
      await boss.work(QUEUES.morningBrief, work, () => brief.sendAll());
      await boss.schedule(QUEUES.morningBrief, MORNING_BRIEF_SCHEDULE.cron, {}, { tz: MORNING_BRIEF_SCHEDULE.tz });
    }
    if (review) {
      await boss.work(QUEUES.weeklyReview, work, () => review.sendAll());
      await boss.schedule(QUEUES.weeklyReview, WEEKLY_REVIEW_SCHEDULE.cron, {}, { tz: WEEKLY_REVIEW_SCHEDULE.tz });
    }
    const { selfCheck } = this.more;
    if (selfCheck) {
      await boss.work(QUEUES.selfCheck, work, async () => void (await selfCheck.run()));
      await boss.schedule(QUEUES.selfCheck, SELF_CHECK_SCHEDULE.cron, {}, { tz: SELF_CHECK_SCHEDULE.tz });
      // M79: at the start too, so a deploy is checked by itself.
      await this.queue.requestSelfCheck();
    }
    if (this.retention) {
      await boss.work(QUEUES.maintenance, work, () => this.maintain());
      await boss.schedule(QUEUES.maintenance, MAINTENANCE_SCHEDULE.cron, {}, { tz: MAINTENANCE_SCHEDULE.tz });
    }
  }

  /**
   * Nightly: run files older than the retention go (the run and its steps stay); M75-T4: the outside requests' log
   * keeps 30 days; M72-T7e: run files and App files no row names go once a day old.
   */
  async maintain(now = new Date()): Promise<number> {
    if (!this.retention) return 0;
    const requests = await outsideRequests.prune(this.prisma, new Date(now.getTime() - OUTSIDE_REQUEST_DAYS * 86_400_000));
    if (requests > 0) this.logger.log(`Deleted ${requests} outside request(s) older than ${OUTSIDE_REQUEST_DAYS} days`);
    await this.sweepOrphans(this.retention.artifacts.root, this.retention.artifacts.orphans(this.prisma), "run file(s)", now);
    if (this.retention.documentsDir) await this.sweepOrphans(this.retention.documentsDir, appFileOrphans(this.prisma), "App file(s)", now);
    const days = await settingOf(this.retention.days);
    if (days === 0) return 0;
    const before = new Date(now.getTime() - days * 86_400_000);
    const pruned = await this.retention.artifacts.prune(this.prisma, before);
    if (pruned > 0) this.logger.log(`Deleted ${pruned} run file(s) older than ${days} days`);
    return pruned;
  }

  /** M72-T7e: files no row names, gone; one that fails is told and the rest of the night's upkeep goes on. */
  private async sweepOrphans(root: string, place: OrphanPlace, what: string, now: Date): Promise<void> {
    try {
      const swept = await sweepOrphans(root, place, now);
      if (swept > 0) this.logger.log(`Deleted ${swept} ${what} no row names`);
    } catch (error) {
      this.logger.warn(`Couldn't sweep the ${what} no row names: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Advances a run; one held back (a rate limit, another run of its pipeline at work) is sent again for when it may go on; one waiting for the user says
   * so on the Storm bot.
   */
  async advance(runId: string): Promise<RunStatus> {
    const status = await this.runner.advance(runId);
    if (status === "QUEUED") {
      const run = await this.prisma.run.findUniqueOrThrow({ where: { runId } });
      if (run.resumeAt) await this.queue.enqueueRun(run, run.resumeAt);
    }
    if (status === "WAITING_FOR_USER") await this.more.notifier?.waiting(runId);
    return status;
  }

  /**
   * A schedule fired: a run on the pipeline's current version, unless it was disabled, the kill switch is on or its App
   * is paused (M72-T7e).
   */
  async trigger(pipelineId: string): Promise<string | null> {
    // The schedule's job carries only the pipeline: Storm scheduled it, for whoever's it is.
    const pipeline = await pipelines.tryGet(
      this.prisma,
      ANY_OWNER,
      { kind: "pipeline", id: pipelineId },
      { include: { user: { include: { settings: true } } } },
    );
    if (!pipeline?.enabled || !pipeline.currentVersionId) return null;
    if (pipeline.user.settings?.paused) {
      this.logger.log(`Kill switch is on: scheduled run of "${pipeline.name}" skipped`);
      return null;
    }
    let runId: string;
    try {
      runId = await this.runner.start(pipeline.currentVersionId, { trigger: "schedule" });
    } catch (error) {
      if (!(error instanceof AppPausedError)) throw error;
      this.logger.log(`${error.message}: scheduled run of "${pipeline.name}" skipped`);
      return null;
    }
    await this.queue.enqueueRun(await this.prisma.run.findUniqueOrThrow({ where: { runId } }));
    return runId;
  }

  /** pg-boss schedules = the enabled pipelines whose current version has a schedule trigger (key: pipelineId). */
  async syncSchedules(): Promise<void> {
    const wanted = await wantedSchedules(this.prisma);
    const boss = this.queue.boss;
    // getSchedules(name) only returns the schedule without a key: list all and filter.
    for (const schedule of await boss.getSchedules()) {
      if (schedule.name === QUEUES.trigger && !wanted.has(schedule.key)) await boss.unschedule(QUEUES.trigger, schedule.key);
    }
    for (const [pipelineId, trigger] of wanted) {
      const data: TriggerJob = { pipelineId };
      await boss.schedule(QUEUES.trigger, trigger.schedule, data, { tz: trigger.tz, key: pipelineId });
    }
  }

  /**
   * At startup: runs interrupted by a stop or crash continue from their last completed step (docs/design.md §2.6), and every
   * queued run gets a job again (a duplicate is harmless).
   */
  async recover(): Promise<void> {
    await this.takeovers?.recover();
    const interrupted = await this.runner.recoverInterrupted();
    if (interrupted.length > 0) this.logger.log(`Resuming ${interrupted.length} interrupted run(s)`);
    for (const run of await this.prisma.run.findMany({ where: { status: "QUEUED" } })) {
      await this.queue.enqueueRun(run, run.resumeAt ?? undefined);
    }
    await this.reflector?.recover();
    // Examples kept while OpenAI was unavailable, or made by another embedding model.
    await this.learning?.backfill().then(
      (n) => n > 0 && this.logger.log(`Embedded ${n} example(s)`),
      (error: Error) => this.logger.warn(`Examples not embedded yet: ${error.message}`),
    );
  }
}
