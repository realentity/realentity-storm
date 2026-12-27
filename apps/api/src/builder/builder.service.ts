import { type ExampleLookups } from "./example-lookups";
import { Prisma, type BuilderChat, type BuilderMessage } from "@realentity/storm-db";
import { apps as appResources, Integrations, PIPELINE_SHOWN, pipelines as pipelineResources, recipes as recipeResources } from "@realentity/storm-db";
import { hasCost, ModelRouter, type ChatMessage, type LlmChat, type LlmUsage } from "@realentity/storm-llm";
import {
  definitionToSource,
  EFFORTS,
  type BuilderChatFilter,
  type BuilderCheckView,
  type BuilderTurnView,
  type SaveAppDraftRequest,
  type BuilderChatSummaryView,
  type BuilderChatView,
  type BuilderDryRunResponse,
  type BuilderMessageRequest,
  type BuilderMessageView,
  type BuilderPlan,
  type BuilderPlanPartStatus,
  type BuilderPlanView,
  type BuilderProposalStatus,
  type BuilderProposalView,
  type CompiledDefinition,
  type AppDefinition,
  type CompiledPolicy,
  type CompileIssue,
  type EffortName,
  BUILDER_CHAT_MAX_TOKENS,
  BUILDER_CHAT_MAX_USD,
  BUILDER_MESSAGE_MAX_USD,
} from "@realentity/storm-shared";
import { diffApps, diffDefinitions, RecipeSchema, setupOf } from "@realentity/storm-steps";
import { appAcronym, mappingsOf, pipelineAcronym, readAppSource, shownPipeline, type AppDraftIds, type AppProposalView } from "@realentity/storm-shared";
import { AppsService } from "../apps/apps.service";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { SAVE_MS } from "../apps/app-lock";
import { EventsService } from "../events/events.service";
import { PipelinesService } from "../pipelines/pipelines.service";
import { RunsService } from "../runs/runs.service";
import { AppDraftsService, type OpenDraft } from "./app-drafts.service";
import { appLookupText, appsBlock, currentAppBlock, draftTypeText, editorDraftBlock } from "./blocks";
import { Builder, chatLimit, chatState, lastPlan, tokensOf, type BuilderRuns, type DraftApp, type TurnBudget } from "./builder";
import { estimateOf } from "./estimate";
import { runData, runList } from "./run-data";
import { stepsOf } from "./steps-taken";

/** The builder's LLM: the model servers of Settings → AI, looked up at each call (M62). */
export const BUILDER_LLM = Symbol("BUILDER_LLM");
/** M70-T3: the example Apps the builder may look up (an ExampleLookups; M72-T10: the eval's hide the case's own). */
export const EXAMPLE_LOOKUPS = Symbol("EXAMPLE_LOOKUPS");

const RECENT_CHATS = 20;
const TITLE_CHARS = 80;
/** M72-T8: the last exchanges (a message of the user's, its answer and its tool calls) a turn is sent again. */
export const EXCHANGES_SENT = 3;
const logger = new Logger("BuilderService");
/** M72-T9: what a chat started as a question about runs is told it is. */
const QUESTION =
  "<question_about_runs>This chat is a question about this pipeline's runs: it only reads. Answer from the runs " +
  "(list_runs, read_run) and the pipeline; don't plan or change anything: a change is made in a chat started for " +
  "it.</question_about_runs>";

/** What a proposal message stores (BuilderMessage.proposal). */
/** M34: what an App proposal stores (BuilderMessage.proposal, kind app). */
interface StoredAppProposal {
  kind: "app";
  status: BuilderProposalStatus;
  summary: string;
  appName: string;
  appSource: string;
  pipelines: CompiledDefinition[];
  savedAppId: string | null;
  /** M70-T4: what changed since the draft's last version (M72-T2: from any chat about the App); null (or missing, before M70): the first one. */
  changedSince?: string[] | null;
  /** M72-T4: as it was when proposed; missing before it. */
  check?: BuilderCheckView | null;
  /** M72-T10: what it is a version of, by id. */
  ids: AppDraftIds;
  /** M75-T5: once saved, each of its pipelines' ids, by the acronym it gives it; missing before. */
  savedPipelines?: Record<string, string>;
}

interface StoredProposal {
  status: BuilderProposalStatus;
  summary: string;
  definition: CompiledDefinition;
  policy: CompiledPolicy;
  warnings: CompileIssue[];
  /** M72-T4: as it was when proposed; missing before it. */
  check?: BuilderCheckView | null;
  savedVersion: number | null;
  /** The reflection suggestion it applies: saving it marks the suggestion done. */
  suggestionId: string | null;
}

/**
 * Builder chats (docs/design.md §2.1, §2.5): a chat per new pipeline or bound to one. Each message the user sends runs one
 * builder turn; a proposal it makes is saved (as the next version) or dry-run only when they ask. The conversation is kept
 * exactly as the API saw it, so later turns replay it unchanged.
 */
@Injectable()
export class BuilderService {
  /** Chats with a turn in progress: one at a time per chat. */
  /** The chats being answered, each with its user. */
  private readonly busy = new Map<string, string>();
  /** M72-T9: how far each of them is, shown with the chat while it is answered. */
  private readonly turns = new Map<string, BuilderTurnView>();
  /** M72-T7: the users whose chats wait for something (whileIdle). */
  private readonly held = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly builder: Builder,
    private readonly router: ModelRouter,
    @Inject(BUILDER_LLM) private readonly llm: LlmChat,
    private readonly integrations: Integrations,
    private readonly pipelines: PipelinesService,
    private readonly runs: RunsService,
    private readonly events: EventsService,
    private readonly apps: AppsService,
    private readonly drafts: AppDraftsService,
    @Inject(EXAMPLE_LOOKUPS) private readonly examples: Pick<ExampleLookups, "list" | "read">,
  ) {}

  /** Recent chats about one pipeline, or (without one) about new pipelines not saved yet. */
  async list(userId: string, filter: BuilderChatFilter): Promise<BuilderChatSummaryView[]> {
    const chats = await this.prisma.client.builderChat.findMany({
      where: { userId, pipelineId: filter.pipelineId ?? null, ...(filter.appId ? { appId: filter.appId } : {}) },
      include: { messages: { where: { role: "user" }, orderBy: { dateCreated: "asc" }, take: 1 } },
      orderBy: { dateUpdated: "desc" },
      take: RECENT_CHATS,
    });
    return chats.map((chat) => summary(chat, chat.messages[0]));
  }

  /** The model is chosen now (Settings, task "builder") and kept for the chat's lifetime. */
  async create(userId: string, pipelineId?: string, appId?: string, readOnly = false): Promise<BuilderChatView> {
    if (pipelineId) await this.findPipeline(userId, pipelineId);
    if (appId) await this.apps.forBuilder(userId, appId);
    const choice = await this.router.choose(userId, "builder");
    const chat = await this.prisma.client.builderChat.create({
      // The system prompt is kept with the chat: a later catalog change must not rewrite what earlier turns saw.
      data: { userId, pipelineId: pipelineId ?? null, appId: appId ?? null, readOnly, model: choice.model, effort: choice.effort, system: this.builder.system },
    });
    return this.get(userId, chat.builderChatId);
  }

  async get(userId: string, chatId: string): Promise<BuilderChatView> {
    const chat = await this.findChat(userId, chatId);
    const [messages, pipeline, suggestions] = await Promise.all([
      this.prisma.client.builderMessage.findMany({ where: { builderChatId: chatId }, orderBy: { dateCreated: "asc" } }),
      // M74-T2d: shown with its App's title.
      chat.pipelineId ? pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: chat.pipelineId }, { select: PIPELINE_SHOWN }) : null,
      chat.pipelineId
        ? this.prisma.client.pipelineSuggestion.findMany({
            where: { userId, pipelineId: chat.pipelineId, status: "OPEN" },
            orderBy: { dateCreated: "desc" },
          })
        : [],
    ]);
    const version = await this.currentVersion(userId, chat.pipelineId);
    const current = (version?.definition as unknown as CompiledDefinition | undefined) ?? null;
    const apps = await this.savedApps(userId);
    const appPipelines = await this.pipelineDefinitions(userId);
    const plans = plansOf(messages);
    const limits = await this.limits(userId);
    return {
      ...summary(
        chat,
        messages.find((m) => m.role === "user"),
      ),
      pipelineName: pipeline ? shownPipeline(pipeline) : null,
      currentVersion: version?.version ?? null,
      tokensUsed: chat.tokensUsed,
      tokenCap: limits.chatTokens,
      costUsd: costOf(messages),
      costCapUsd: hasCost(chat.model) ? limits.chatUsd : null,
      messageCapUsd: hasCost(chat.model) ? limits.messageUsd : null,
      turn: this.turns.get(chatId) ?? null,
      messages: messages.map((m) => messageView(m, current, apps, appPipelines, plans.get(m.builderMessageId) ?? null)),
      plan: await this.planView(userId, chat, messages, plans),
      suggestions: suggestions.map((s) => ({
        suggestionId: s.suggestionId,
        pipelineId: s.pipelineId,
        pipelineName: pipeline ? shownPipeline(pipeline) : "",
        text: s.text,
        rationale: s.rationale,
        status: s.status,
        dateCreated: s.dateCreated.toISOString(),
      })),
      available: await this.integrations.configured(userId),
    };
  }

  /**
   * M72-T3: the chat's plan as it is now (its latest version), each part built when the chat's draft (an App's) or its
   * latest proposal (a pipeline's) has it, saved when that was saved. M74-T7c: by acronym, whatever its title is now.
   */
  private async planView(userId: string, chat: BuilderChat, messages: BuilderMessage[], plans: Map<string, StatedPlan>): Promise<BuilderPlanView | null> {
    const last = messages.findLast((m) => plans.has(m.builderMessageId));
    if (!last) return null;
    const { version, plan } = plans.get(last.builderMessageId)!;
    const draft = chat.appDraftId ? await this.drafts.latestOf(userId, chat.appDraftId).catch(() => null) : null;
    const proposed = messages
      .map((m) => m.proposal as unknown as (StoredProposal & { kind?: undefined }) | StoredAppProposal | null)
      .findLast((p): p is StoredProposal & { kind?: undefined } => p !== null && p.kind !== "app");
    const done = (status: string): BuilderPlanPartStatus => (status === "saved" ? "saved" : "built");
    const statusOf = (acronym: string): BuilderPlanPartStatus => {
      if (draft?.pipelines.some((p) => pipelineAcronym(p.definition) === acronym)) return done(draft.status);
      if (proposed && pipelineAcronym(proposed.definition) === acronym) return done(proposed.status);
      return "planned";
    };
    const parts: BuilderPlanView["parts"] = [];
    if (plan.app) {
      const built = draft && appAcronym(readAppSource(draft.source)) === plan.app.acronym;
      parts.push({ kind: "app", acronym: plan.app.acronym, title: plan.app.title, status: built ? done(draft.status) : "planned" });
    }
    for (const p of plan.pipelines) parts.push({ kind: "pipeline", acronym: p.acronym, title: p.title, status: statusOf(p.acronym) });
    const estimate = estimateOf(chat.model, parts.filter((p) => p.status === "planned").length);
    return { version, plan, parts, estimate, dateUpdated: last.dateCreated.toISOString() };
  }

  /**
   * M72-T8: where the chat stands, for a turn that is sent only its last exchanges: its plan as it is now, with the
   * decisions made in it, and how far each part is. Null: it has no plan yet.
   */
  private async chatStateBlock(userId: string, chat: BuilderChat, messages: BuilderMessage[]): Promise<string | null> {
    const view = await this.planView(userId, chat, messages, plansOf(messages));
    if (!view) return null;
    const parts = view.parts.map((p) => `- ${p.kind === "app" ? "The App" : "Pipeline"} "${p.acronym}" ("${p.title}"): ${p.status}`);
    return [
      "<chat_state>",
      `Where this chat stands. Only its last ${EXCHANGES_SENT} exchanges are shown again: what was decided before them is in the plan.`,
      `The plan (version ${view.version}), as you stated it last:`,
      JSON.stringify(view.plan),
      ...(parts.length > 0 ? ["Its parts (read_part shows one as it is):", ...parts] : []),
      "</chat_state>",
    ].join("\n");
  }

  /** The builder's limits, from Settings → AI: in USD (M72-T5), and in tokens for a model without a price (M62). */
  private async limits(userId: string): Promise<{ messageUsd: number; chatUsd: number; chatTokens: number }> {
    const settings = await this.prisma.client.userSetting.findUnique({
      where: { userId },
      select: { builderMessageMaxUsd: true, builderChatMaxUsd: true, builderChatMaxTokens: true },
    });
    return {
      messageUsd: Number(settings?.builderMessageMaxUsd ?? BUILDER_MESSAGE_MAX_USD),
      chatUsd: Number(settings?.builderChatMaxUsd ?? BUILDER_CHAT_MAX_USD),
      chatTokens: settings?.builderChatMaxTokens ?? BUILDER_CHAT_MAX_TOKENS,
    };
  }

  /** M72-T5: what the chat's next message may use: failed messages' calls count too. */
  private async budget(userId: string, chat: BuilderChat): Promise<TurnBudget> {
    const { messageUsd, chatUsd, chatTokens } = await this.limits(userId);
    if (!hasCost(chat.model)) return { tokensLeft: chatTokens - chat.tokensUsed };
    const messages = await this.prisma.client.builderMessage.findMany({ where: { builderChatId: chat.builderChatId }, select: { llmUsage: true } });
    return { messageUsd, chatUsd, chatSpentUsd: costOf(messages) };
  }

  /** M72-T5: whether the chat has reached its limit: it takes no more messages. */
  async atLimit(userId: string, chat: BuilderChat): Promise<boolean> {
    return chatLimit(await this.budget(userId, chat)) !== null;
  }

  /** One builder turn: the user's message, the builder's answer (and proposal, if it made one). */
  async send(userId: string, chatId: string, body: BuilderMessageRequest): Promise<BuilderChatView> {
    if (!(await this.integrations.configured(userId))) throw new ServiceUnavailableException("The builder needs a model: set up Claude or a model server in Settings → AI");
    const chat = await this.findChat(userId, chatId);
    const limit = chatLimit(await this.budget(userId, chat));
    if (limit) throw new ConflictException(limit);
    if (this.busy.has(chatId)) throw new ConflictException("The builder is still answering the previous message");
    if (this.held.has(userId)) throw new ConflictException("A draft is being restored: send the message again in a moment");
    this.busy.set(chatId, userId);
    // M72-T9: how far the turn is, kept beside `busy` while it runs, shown to whoever has the chat open. An event that
    // isn't sent doesn't stop the turn.
    const startedAt = new Date().toISOString();
    const progress = async (now: Omit<BuilderTurnView, "startedAt">) => {
      this.turns.set(chatId, { startedAt, ...now });
      await this.events.publish(userId, { type: "builder", chatId }).catch((error: unknown) => {
        logger.warn(`A chat's progress wasn't sent: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    let answered: BuilderChatView;
    try {
      await progress({ calls: 0, costUsd: 0, tokens: 0, doing: null, built: [] });
      answered = await this.turn(userId, chat, body, progress);
    } finally {
      this.busy.delete(chatId);
      this.turns.delete(chatId);
      await this.events.publish(userId, { type: "builder", chatId });
    }
    return { ...answered, turn: null };
  }

  /**
   * M72-T7: `work` while none of the user's chats is being answered, and none begins: an answer changes the draft as it
   * was when it began, whatever is in it by then.
   */
  async whileIdle<T>(userId: string, work: () => Promise<T>): Promise<T> {
    if ([...this.busy.values()].includes(userId)) throw new ConflictException("The builder is answering in a chat: wait until it is done, or it could replace what is restored");
    if (this.held.has(userId)) throw new ConflictException("Another draft is being restored: try again in a moment");
    this.held.add(userId);
    try {
      return await work();
    } finally {
      this.held.delete(userId);
    }
  }

  /**
   * Saves a proposal as the pipeline's next version (or v1 of a new pipeline, which the chat then belongs to). M77-T3b:
   * a new one that names no App is saved in a small App of its own.
   */
  async save(userId: string, chatId: string, messageId: string): Promise<BuilderChatView> {
    const chat = await this.findChat(userId, chatId);
    const { message, proposal } = await this.openProposal(chatId, messageId);
    const source = await this.proposalSource(userId, chat.pipelineId, proposal.definition);
    const pipeline = chat.pipelineId
      ? await this.pipelines.addVersion(userId, chat.pipelineId, source, { builderChatId: chatId })
      : proposal.definition.app
        ? await this.pipelines.create(userId, source, { builderChatId: chatId })
        : await this.pipelines.createInNewApp(userId, source, { builderChatId: chatId });
    await this.prisma.client.$transaction(async (tx) => {
      await tx.builderMessage.update({
        where: { builderMessageId: message.builderMessageId },
        data: { proposal: json({ ...proposal, status: "saved", savedVersion: pipeline.currentVersion }) },
      });
      if (!chat.pipelineId) await tx.builderChat.update({ where: { builderChatId: chatId }, data: { pipelineId: pipeline.pipelineId } });
      if (proposal.suggestionId) {
        await tx.pipelineSuggestion.updateMany({ where: { suggestionId: proposal.suggestionId, userId }, data: { status: "DONE" } });
      }
    });
    await this.changed(userId, chatId, proposal.suggestionId !== null);
    return this.get(userId, chatId);
  }

  /**
   * M34: an App proposal saved: since M72-T2, its App's draft, which the proposal is the latest version of (a proposal
   * from before drafts becomes one first). AppDraftsService.save checks it whole and saves it, or refuses. The proposal
   * is marked saved in the same transaction: a save that fails leaves it open, to save again.
   */
  async saveApp(userId: string, chatId: string, messageId: string, body: SaveAppDraftRequest = { overChanges: false, breakUses: false }): Promise<BuilderChatView> {
    await this.prisma.transaction(() => this.saveAppProposal(userId, chatId, messageId, body), SAVE_MS);
    await this.changed(userId, chatId, false);
    return this.get(userId, chatId);
  }

  private async saveAppProposal(userId: string, chatId: string, messageId: string, body: SaveAppDraftRequest): Promise<void> {
    await this.findChat(userId, chatId);
    const message = await this.prisma.client.builderMessage.findFirst({ where: { builderMessageId: messageId, builderChatId: chatId } });
    const stored = message?.proposal as unknown as StoredAppProposal | null | undefined;
    if (!message || stored?.kind !== "app") throw new NotFoundException();
    if (stored.status !== "open") throw new ConflictException(`This proposal was ${stored.status}`);

    // M72-T10: the draft this proposal is a version of: the one its message made, by id. Never an older proposal over a
    // newer draft.
    const made = await this.drafts.ofMessage(userId, messageId);
    if (made && made.status !== "open") throw new ConflictException(`The draft of "${stored.appName}" was ${made.status} since`);
    if (made && made.messageId !== messageId) {
      throw new ConflictException(`The draft of "${stored.appName}" changed since this proposal (in another chat, or in the designer): save it from there`);
    }
    let draftId = made?.draftId;
    if (!draftId) {
      // A proposal from before drafts: it becomes one, of the chat's App (or a new one), unless that App's draft is open.
      const { ids } = stored;
      if (ids.appId && (await this.drafts.ofApp(userId, ids.appId))) throw new ConflictException(`A newer draft of "${stored.appName}" is open in another chat`);
      const change = { ids, appSource: stored.appSource, pipelines: stored.pipelines, summary: stored.summary };
      draftId = await this.prisma.client.$transaction((tx) => this.drafts.record(tx, userId, chatId, messageId, change));
    }

    const { appId, pipelines } = await this.drafts.save(userId, draftId, body, chatId);
    const saved: StoredAppProposal = { ...stored, status: "saved", savedAppId: appId, savedPipelines: pipelines };
    await this.prisma.client.$transaction([
      this.prisma.client.builderMessage.update({ where: { builderMessageId: messageId }, data: { proposal: json(saved) } }),
      this.prisma.client.builderChat.update({ where: { builderChatId: chatId }, data: { appId } }),
    ]);
  }

  /** A dry run of a proposal: it becomes the pipeline's draft (a new pipeline gets one, and the chat with it). */
  async dryRun(userId: string, chatId: string, messageId: string): Promise<BuilderDryRunResponse> {
    const chat = await this.findChat(userId, chatId);
    const { proposal } = await this.openProposal(chatId, messageId);
    const source = await this.proposalSource(userId, chat.pipelineId, proposal.definition);
    // M77-T3b: a new pipeline of no App gets a small App of its own, made with its draft.
    const { pipeline, run } =
      chat.pipelineId || proposal.definition.app
        ? await this.pipelines.dryRun(userId, source, chat.pipelineId ?? undefined)
        : await this.pipelines.dryRunInNewApp(userId, source);
    if (!chat.pipelineId) {
      await this.prisma.client.builderChat.update({ where: { builderChatId: chatId }, data: { pipelineId: pipeline.pipelineId } });
    }
    await this.changed(userId, chatId, false);
    return { chat: await this.get(userId, chatId), run };
  }

  /**
   * M77-T3b: the text a proposal is saved or run as: one that names no App, of a pipeline that is in one (its first dry
   * run made it), stays in it.
   */
  private async proposalSource(userId: string, pipelineId: string | null, definition: CompiledDefinition): Promise<string> {
    if (definition.app || !pipelineId) return definitionToSource(definition);
    const { app } = await this.pipelines.get(userId, pipelineId);
    return definitionToSource(app ? { ...definition, app: app.acronym } : definition);
  }

  private async turn(
    userId: string,
    chat: BuilderChat,
    body: BuilderMessageRequest,
    progress: (now: Omit<BuilderTurnView, "startedAt">) => Promise<void>,
  ): Promise<BuilderChatView> {
    const suggestion = body.suggestionId ? await this.openSuggestion(userId, chat, body.suggestionId) : null;
    const earlier = await this.prisma.client.builderMessage.findMany({
      where: { builderChatId: chat.builderChatId },
      orderBy: { dateCreated: "asc" },
    });
    // M72-T8: the chat's last exchanges are sent, not all of it; where it stands is worked out from all of it.
    const answered = earlier.filter((m) => m.transcript !== null);
    const firstKept = answered.filter((m) => m.role === "user").at(-EXCHANGES_SENT);
    const transcripts = (messages: BuilderMessage[]) => messages.flatMap((m) => (m.transcript as ChatMessage[] | null) ?? []);
    const history = transcripts(firstKept ? answered.slice(answered.indexOf(firstKept)) : answered);
    const state = chatState(transcripts(answered));
    const current = await this.currentVersion(userId, chat.pipelineId);
    const currentDefinition = current ? (current.definition as unknown as CompiledDefinition) : null;

    // What the builder sees: the current version when it hasn't seen it yet, a suggestion to apply, the user's message.
    const parts: string[] = [];
    if (current && !history.some((m) => m.role === "user" && JSON.stringify(m.content).includes(current.pipelineVersionId))) {
      parts.push(
        `<current_pipeline version="${current.version}" id="${current.pipelineVersionId}">\n${definitionToSource(currentDefinition!)}</current_pipeline>`,
      );
    }
    // M34: the user's Apps (names and their types' fields), and the App this chat is about, whole, with its pipelines.
    // M74-T2c1: with their acronyms as saved.
    const appsList = (await this.savedApps(userId)).map((a) => a.definition);
    const appsShown = appsBlock(appsList);
    if (appsShown !== lastShown(history, "apps")) parts.push(appsShown);
    const about = chat.appId ? await this.apps.forBuilder(userId, chat.appId) : null;
    if (about) {
      const block = currentAppBlock(about);
      if (block !== lastShown(history, "current_app")) parts.push(block);
    }
    const recipes = await this.recipesBlock(userId);
    if (recipes !== lastShown(history, "saved_recipes")) parts.push(recipes);
    // M38-T5: what the editor has open, when it changed since the builder last saw it, and what the user is on there.
    if (body.editor) {
      const draft = editorDraftBlock(body.editor.source);
      if (draft !== lastShown(history, "editor_draft")) parts.push(draft);
      if (body.editor.focus) parts.push(`<editor_focus>${body.editor.focus}</editor_focus>`);
    }
    // M72-T9: a question about runs is said to be one, as what it may do.
    if (chat.readOnly && QUESTION !== lastShown(history, "question_about_runs")) parts.push(QUESTION);
    const where = await this.chatStateBlock(userId, chat, earlier);
    if (where && where !== lastShown(history, "chat_state")) parts.push(where);
    if (suggestion) {
      parts.push(
        `<reflection_suggestion>\n${suggestion.text}${suggestion.rationale ? `\nWhy: ${suggestion.rationale}` : ""}\n</reflection_suggestion>`,
      );
    }
    parts.push(body.text);
    const user: ChatMessage = { role: "user", content: [{ type: "text", text: parts.join("\n\n") }] };

    const result = await this.builder.turn({
      choice: { model: chat.model, effort: (EFFORTS as readonly string[]).includes(chat.effort) ? (chat.effort as EffortName) : "high", owner: userId },
      history,
      state,
      user,
      readOnly: chat.readOnly,
      progress,
      current: currentDefinition,
      runs: chat.pipelineId ? this.runsOf(userId, chat.pipelineId) : null,
      system: chat.system ?? undefined,
      budget: await this.budget(userId, chat),
      apps: appsList,
      // M72-T10: by id: what the builder names is resolved to one once. M74-T7b: by acronym: titles may repeat.
      appIds: Object.fromEntries((await this.savedApps(userId)).map((a) => [appAcronym(a.definition), a.appId])),
      ...(about && chat.appId ? { appPipelines: about.pipelines, appId: chat.appId, appPipelineIds: about.pipelineIds } : {}),
      // M70-T4, M72-T2: the App draft the chat works on, changed in place by the next proposal.
      draft: draftApp(await this.drafts.ofChat(userId, chat)),
      // M72-T4: what edit_part changes: the chat's open pipeline proposal, the App as written, the editor's draft.
      proposed: openPipeline(earlier, current?.savedAt ?? current?.dateCreated ?? null),
      ...(about ? { appSource: about.source } : {}),
      ...(body.editor ? { editor: body.editor.source } : {}),
      // M72-T4: an App's draft checked as Save all checks it, a pipeline as its Save does.
      check: async (what) =>
        "app" in what
          ? this.drafts.check(userId, { ids: what.app.ids, appSource: what.app.source, pipelines: what.app.pipelines })
          : { errors: await this.pipelines.problems(userId, definitionToSource(what.pipeline), chat.pipelineId ?? undefined), warnings: [] },
      // M72-T5: what each part's build is shown too, whatever the chat was shown before.
      context: [appsShown, recipes].join("\n\n"),
      // M70-T3: the examples, and the user's Apps whole.
      lookups: {
        examples: () => this.examples.list(),
        example: (id) => this.examples.read(id),
        app: async (acronym) => {
          // M74-T7b: by its acronym only.
          const found = (await this.savedApps(userId)).find((a) => a.definition.acronym === acronym.trim());
          const app = found ? await this.apps.forBuilder(userId, found.appId) : null;
          return app && appLookupText(app);
        },
      },
      draftType: async (runId, stepKey) => {
        if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
        const draft = await this.apps.draftType(userId, { runId, stepKey }).catch(() => null);
        return draft && draftTypeText(draft);
      },
    });

    const proposal: StoredProposal | null = result.proposal && {
      status: "open",
      summary: result.proposal.summary,
      definition: result.proposal.compiled.definition,
      policy: result.proposal.compiled.policy,
      warnings: result.proposal.compiled.warnings,
      check: result.check,
      savedVersion: null,
      suggestionId: suggestion?.suggestionId ?? null,
    };
    const appProposal: StoredAppProposal | null = result.appProposal && {
      kind: "app",
      status: "open",
      summary: result.appProposal.summary,
      appName: result.appProposal.app.title,
      appSource: result.appProposal.source,
      pipelines: result.appProposal.pipelines.map((p) => p.definition),
      savedAppId: null,
      changedSince: result.appProposal.changedSince,
      check: result.check,
      ids: result.appProposal.ids,
    };
    const ok = result.transcript !== null;
    await this.prisma.client.$transaction(async (tx) => {
      if (proposal || appProposal) await this.supersede(tx, chat.builderChatId);
      const now = Date.now();
      await tx.builderMessage.create({
        data: {
          builderChatId: chat.builderChatId,
          role: "user",
          text: body.text,
          transcript: ok ? json([user]) : Prisma.DbNull,
          suggestionId: suggestion?.suggestionId ?? null,
          dateCreated: new Date(now),
        },
      });
      const answer = await tx.builderMessage.create({
        data: {
          builderChatId: chat.builderChatId,
          role: "assistant",
          text: result.text,
          transcript: ok ? json(result.transcript) : Prisma.DbNull,
          proposal: proposal ? json(proposal) : appProposal ? json(appProposal) : Prisma.DbNull,
          compileErrors: result.compileErrors ? json(result.compileErrors) : Prisma.DbNull,
          error: result.error,
          llmUsage: json(result.usage),
          // After the user's message, whatever the clock resolution.
          dateCreated: new Date(now + 1),
        },
      });
      await tx.builderChat.update({
        where: { builderChatId: chat.builderChatId },
        data: { tokensUsed: { increment: tokensOf(result.usage) } },
      });
      // M72-T2: an App proposal is the next version of its App's draft.
      if (appProposal) {
        await this.drafts.record(tx, userId, chat.builderChatId, answer.builderMessageId, {
          ids: result.appProposal!.ids,
          appSource: appProposal.appSource,
          pipelines: appProposal.pipelines,
          summary: appProposal.summary,
        });
      }
    });
    await this.changed(userId, chat.builderChatId, false);
    return this.get(userId, chat.builderChatId);
  }

  /** A newer proposal replaces the open ones before it. */
  private async supersede(tx: Prisma.TransactionClient, chatId: string): Promise<void> {
    const open = await tx.builderMessage.findMany({
      where: { builderChatId: chatId, role: "assistant", proposal: { not: Prisma.DbNull } },
    });
    for (const message of open) {
      const proposal = message.proposal as unknown as StoredProposal;
      if (proposal.status !== "open") continue;
      await tx.builderMessage.update({
        where: { builderMessageId: message.builderMessageId },
        data: { proposal: json({ ...proposal, status: "superseded" }) },
      });
    }
  }

  /** The user's pipelines' current definitions, with their ids (M72-T10: an App proposal's are compared with them by id). */
  private async pipelineDefinitions(userId: string): Promise<SavedPipeline[]> {
    const saved = await pipelineResources.listCurrent(this.prisma.client, { userId });
    return saved.map(({ version: v }) => ({ pipelineId: v.pipelineId, definition: v.definition as unknown as CompiledDefinition }));
  }

  /** M72-T10: the user's saved Apps' current definitions, with their ids, by title. */
  private async savedApps(userId: string): Promise<SavedApp[]> {
    const saved = await appResources.listCurrent(this.prisma.client, { userId }, { orderBy: { name: "asc" } });
    // M74-T2c1: with its acronym as saved (its text may be from before it had one).
    return saved.map(({ app, version: v }) => ({ appId: v.appId, definition: { ...readAppSource(v.source), acronym: app.acronym } }));
  }

  private runsOf(userId: string, pipelineId: string): BuilderRuns {
    return {
      list: async (limit) => runList(await this.runs.list(userId, { pipelineId, limit })),
      read: async (runId, stepKey) => {
        if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
        const run = await this.runs.get(userId, runId).catch((error: unknown) => {
          if (error instanceof NotFoundException) return null;
          throw error;
        });
        return run && run.pipelineId === pipelineId ? runData(run, stepKey) : null;
      },
    };
  }

  private async openProposal(chatId: string, messageId: string): Promise<{ message: BuilderMessage; proposal: StoredProposal }> {
    const message = await this.prisma.client.builderMessage.findFirst({ where: { builderMessageId: messageId, builderChatId: chatId } });
    const proposal = message?.proposal as unknown as StoredProposal | null | undefined;
    if (!message || !proposal || (proposal as unknown as { kind?: string }).kind === "app") throw new NotFoundException();
    if (proposal.status !== "open") throw new ConflictException(`This proposal was ${proposal.status}`);
    return { message, proposal };
  }

  private async openSuggestion(userId: string, chat: BuilderChat, suggestionId: string) {
    const suggestion = await this.prisma.client.pipelineSuggestion.findFirst({
      where: { suggestionId, userId, pipelineId: chat.pipelineId ?? undefined, status: "OPEN" },
    });
    if (!suggestion || !chat.pipelineId) {
      throw new BadRequestException({
        message: "No such open suggestion for this pipeline",
        errors: [{ path: "suggestionId", message: "not found" }],
      });
    }
    return suggestion;
  }

  private async findChat(userId: string, chatId: string): Promise<BuilderChat> {
    const chat = await this.prisma.client.builderChat.findFirst({ where: { builderChatId: chatId, userId } });
    if (!chat) throw new NotFoundException();
    return chat;
  }

  private async findPipeline(userId: string, pipelineId: string): Promise<void> {
    const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
    if (!pipeline) throw new NotFoundException();
  }

  /** The recipes browser.extract can use (latest versions), as the builder sees them in the user's message. */
  private async recipesBlock(userId: string): Promise<string> {
    const rows = await recipeResources.list(this.prisma.client, { userId });
    const lines: string[] = [];
    for (const { latest: row, ...recipe } of rows) {
      if (!row) continue;
      const parsed = RecipeSchema.safeParse(row.steps);
      const params = parsed.success
        ? Object.entries(parsed.data.params).map(([name, p]) => `${name}${p.description ? ` (${p.description})` : ""}`)
        : [];
      const fields = parsed.success ? Object.keys(parsed.data.fields).join(", ") : "";
      const detail = parsed.success && parsed.data.detail ? `; detail fields ${Object.keys(parsed.data.detail.fields).join(", ")}` : "";
      lines.push(
        `- ${recipe.acronym} ("${recipe.title}", ${recipe.site}) v${row.version}: params ${params.join(", ") || "none"}; fields ${fields || "none"}${detail}${row.brokenAt ? "; broken: needs teaching again" : ""}`,
      );
    }
    return `<saved_recipes>\n${lines.length > 0 ? lines.join("\n") : "none yet"}\n</saved_recipes>`;
  }

  private async currentVersion(userId: string, pipelineId: string | null) {
    if (!pipelineId) return null;
    return (await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId }))?.version ?? null;
  }

  private async changed(userId: string, chatId: string, learning: boolean): Promise<void> {
    await this.events.publish(userId, { type: "builder", chatId });
    if (learning) await this.events.publish(userId, { type: "learning" });
  }
}

/** The last <tag> block the user's messages showed the builder, or null: shown again only when it changed. */
function lastShown(history: ChatMessage[], tag: string): string | null {
  const pattern = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "g");
  let last: string | null = null;
  for (const message of history) {
    if (message.role !== "user") continue;
    for (const block of message.content) {
      if (block.type === "text" && typeof block.text === "string") for (const match of block.text.matchAll(pattern)) last = match[0];
    }
  }
  return last;
}

function summary(chat: BuilderChat, first: BuilderMessage | undefined): BuilderChatSummaryView {
  const title = first?.text.replace(/\s+/g, " ").trim() ?? "";
  return {
    chatId: chat.builderChatId,
    pipelineId: chat.pipelineId,
    appId: chat.appId,
    readOnly: chat.readOnly,
    title: title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1)}…` : title || "New chat",
    model: chat.model,
    dateCreated: chat.dateCreated.toISOString(),
    dateUpdated: chat.dateUpdated.toISOString(),
  };
}

/** M72-T10: a saved App, or pipeline, with its id. */
interface SavedApp {
  appId: string;
  definition: AppDefinition;
}
interface SavedPipeline {
  pipelineId: string;
  definition: CompiledDefinition;
}

function messageView(
  message: BuilderMessage,
  current: CompiledDefinition | null,
  apps: SavedApp[],
  pipelines: SavedPipeline[],
  plan: StatedPlan | null,
): BuilderMessageView {
  const raw = message.proposal as unknown as (StoredProposal & { kind?: undefined }) | StoredAppProposal | null;
  const appProposal = raw?.kind === "app" ? appProposalView(raw, apps, pipelines) : null;
  const stored = raw?.kind === "app" ? null : raw;
  const proposal: BuilderProposalView | null = stored && {
    status: stored.status,
    summary: stored.summary,
    source: definitionToSource(stored.definition),
    definition: stored.definition,
    policy: stored.policy,
    warnings: stored.warnings,
    check: stored.check ?? null,
    // Against the current version as it is now: another version may have been saved since.
    diff: stored.status === "open" && current ? diffDefinitions(current, stored.definition) : null,
    savedVersion: stored.savedVersion,
    // M75-T5: in its type's order (jsonb keeps none), its App the one it is in by id, else by the acronym it names.
    mappings: mappingsOf(stored.definition, proposalApp(stored.definition, apps)?.definition.types),
  };
  return {
    messageId: message.builderMessageId,
    role: message.role === "user" ? "user" : "assistant",
    text: message.text,
    steps: message.role === "assistant" ? stepsOf((message.transcript as ChatMessage[] | null) ?? []) : [],
    proposal,
    appProposal,
    plan,
    compileErrors: (message.compileErrors as CompileIssue[] | null) ?? null,
    error: message.error,
    costUsd: usageOf(message)?.costUsd ?? null,
    dateCreated: message.dateCreated.toISOString(),
  };
}

/**
 * M72-T4: the chat's open pipeline proposal (not saved, not superseded): edit_part changes it. Not one from before the
 * version saved now: changing that would undo what was saved since (by hand, or from another chat).
 */
function openPipeline(messages: BuilderMessage[], savedAt: Date | null): CompiledDefinition | null {
  const message = messages.findLast((m) => m.proposal !== null && (m.proposal as unknown as StoredAppProposal).kind !== "app");
  const stored = message?.proposal as unknown as StoredProposal | undefined;
  if (!message || stored?.status !== "open") return null;
  return savedAt && savedAt > message.dateCreated ? null : stored.definition;
}

/** M72-T2: a draft as the builder changes it: the App and its pipelines, each whole. */
/** M74-T2c1: an App's text that leaves out its acronym keeps the one it has (`kept`): no change for that. */
function keepsAcronym(app: AppDefinition, kept: AppDefinition): AppDefinition {
  return { ...app, acronym: app.acronym ?? kept.acronym };
}

function draftApp(draft: OpenDraft | null): DraftApp | null {
  if (!draft) return null;
  // M72-T10: what it is a version of, by id: its App, itself, and the saved pipelines its pipelines change.
  // M74-T7b: by their acronyms.
  const pipelines = Object.fromEntries(draft.pipelines.flatMap((p) => (p.pipelineId ? [[pipelineAcronym(p.definition), p.pipelineId]] : [])));
  return { app: readAppSource(draft.source), source: draft.source, pipelines: draft.pipelines.map((p) => p.definition), ids: { appId: draft.appId, draftId: draft.draftId, pipelines } };
}

/** M72-T3: a plan the builder stated in a message, and which version of the chat's plan it is. */
interface StatedPlan {
  version: number;
  plan: BuilderPlan;
}

/**
 * M72-T3: the plans stated in a chat, kept in its messages' transcripts: each message's last one
 * that holds, numbered in order as the versions of the chat's plan.
 */
function plansOf(messages: BuilderMessage[]): Map<string, StatedPlan> {
  const plans = new Map<string, StatedPlan>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const plan = lastPlan((message.transcript as ChatMessage[] | null) ?? []);
    if (plan) plans.set(message.builderMessageId, { version: plans.size + 1, plan });
  }
  return plans;
}

/** An App proposal against the user's Apps and pipelines as they are now: another version may have been saved since. */
function appProposalView(stored: StoredAppProposal, apps: SavedApp[], pipelines: SavedPipeline[]): AppProposalView {
  // M72-T10: compared with what it is a version of, by id (as Save saves it).
  const { ids } = stored;
  const saved = apps.find((a) => a.appId === ids.appId);
  const current = saved?.definition;
  const open = stored.status === "open";
  const proposed = typesOf(stored.appSource);
  return {
    status: stored.status,
    summary: stored.summary,
    app: {
      name: stored.appName,
      source: stored.appSource,
      isNew: !current,
      changes: open && current ? diffApps(current, keepsAcronym(readAppSource(stored.appSource), current)) : [],
      appId: saved?.appId ?? null,
      nameNow: current?.title ?? null,
    },
    pipelines: stored.pipelines.map((definition) => {
      // M74-T7b: by its acronym, which a rename keeps.
      const id = ids.pipelines[pipelineAcronym(definition)];
      const was = pipelines.find((p) => p.pipelineId === id);
      const before = was?.definition;
      return {
        name: definition.title,
        source: definitionToSource(definition),
        isNew: !before,
        changes: open && before ? diffDefinitions(before, definition).summary.split("\n").filter(Boolean) : [],
        pipelineId: was?.pipelineId ?? null,
        nameNow: before?.title ?? null,
        // As its mapper lists them: jsonb keeps no order of keys.
        mappings: mappingsOf(definition, proposed),
        savedPipelineId: stored.savedPipelines?.[pipelineAcronym(definition)] ?? null,
      };
    }),
    changedSince: stored.changedSince ?? null,
    check: stored.check ?? null,
    setup: setupOf(stored.pipelines).map((n) => n.label),
    savedAppId: stored.savedAppId,
  };
}

/** M75-T5: the saved App a pipeline proposal is in: by id, else by the acronym its text names (to show, never to write). */
function proposalApp(definition: CompiledDefinition, apps: SavedApp[]): SavedApp | undefined {
  const id = definition.refs?.appId;
  if (id) return apps.find((a) => a.appId === id);
  return definition.app ? apps.find((a) => appAcronym(a.definition) === definition.app) : undefined;
}

/** M75-T5: the types of a proposal's App, to list its mappers in their order; none when its text doesn't read. */
function typesOf(appSource: string): AppDefinition["types"] | undefined {
  try {
    return readAppSource(appSource).types;
  } catch {
    return undefined;
  }
}

function usageOf(message: Pick<BuilderMessage, "llmUsage">): LlmUsage | null {
  return (message.llmUsage as LlmUsage | null) ?? null;
}

/** What a chat's messages cost, the failed ones too. */
function costOf(messages: Pick<BuilderMessage, "llmUsage">[]): number {
  return round(messages.reduce((sum, m) => sum + (usageOf(m)?.costUsd ?? 0), 0));
}

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function round(usd: number): number {
  return Math.round(usd * 1_000_000) / 1_000_000;
}
