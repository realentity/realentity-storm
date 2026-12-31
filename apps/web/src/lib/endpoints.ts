import {
  type OutsideRequestView,
  type OutsideSystemView,
  type AppDraftSummaryView,
  type AppDraftView,
  type RestoreListView,
  type RestorePreviewView,
  type RestoreRequest,
  type ReferenceBindings,
  type IntegrationCreate,
  type IntegrationTestView,
  type IntegrationUpdate,
  type IntegrationView,
  type EmailAccountRequest,
  type EmailAccountUpdate,
  type EmailAccountView,
  type ApplyTopicBackfillRequest,
  type TopicBackfillRequest,
  type TopicBackfillView,
  type MergeTopicRequest,
  type SplitTopicRequest,
  type TopicChangeView,
  type TopicFactNoLongerTrueRequest,
  type TopicFactRequest,
  type TopicFactView,
  type TopicDirectionRequest,
  type TopicLinkView,
  type TopicSourceRequest,
  type TopicSourceView,
  type TopicSuggestionView,
  type TopicUpkeepView,
  type TopicRequest,
  type TopicUpdateRequest,
  type TopicView,
  type AppDetailView,
  type DataAction,
  type DataActionCounts,
  type DataActionPreview,
  type AppDriftView,
  type AppEntityView,
  type AppListQuery,
  type AppListView,
  type AppMenuItem,
  type AppSummaryView,
  type SystemAppKey,
  type SystemAppView,
  type AppCheckView,
  type ChecklistView,
  type ExampleNeed,
  type AppExampleView,
  type ExampleUpdateCheckView,
  type SetupView,
  type AppMapView,
  type AppPreviewView,
  type AppReportView,
  type BundleCheckView,
  type BundleMode,
  type BundleExportView,
  type DraftTypeRequest,
  type DraftTypeView,
  type EntityListView,
  type EntityQuery,
  type HealthView,
  type SelfCheckRequestView,
  type CostsView,
  type DataTypesView,
  type ApproveProposalRequest,
  type BatchDecisionView,
  type DecideBatchRequest,
  type BuilderChatSummaryView,
  type BuilderChatView,
  type BuilderDryRunResponse,
  type CompilePipelineResponse,
  type CreateCredentialRequest,
  type CreateRuleRequest,
  type CredentialView,
  type AppUsesRequest,
  type AppUseChoiceView,
  type AppUseView,
  type ApprovedTargetView,
  type BindingsRequest,
  type BindingView,
  type DocumentView,
  type FileRef,
  type DryRunPipelineResponse,
  type FactRequest,
  type FactView,
  type FailureCountView,
  type GoogleClientRequest,
  type GoogleClientView,
  type GoogleStatusView,
  type ImportRecipeRequest,
  type KillSwitchView,
  type LearningView,
  type LiveView,
  type TakeoverView,
  type LoginRequest,
  type PipelineDetailView,
  type PipelineSummaryView,
  type PipelineVersionView,
  type ProposalStatusName,
  type ProposalView,
  type QuestionView,
  type RecipeDetailView,
  type RecipeSummaryView,
  type RunDetailView,
  type RunFilter,
  type RuleView,
  type RunSummaryView,
  type ScheduledStartView,
  type SessionView,
  type SettingsRequest,
  type SettingsView,
  type TelegramCommandsView,
  type TelegramConnectionRequest,
  type TelegramAppBotRequest,
  type TelegramAppBotSaved,
  type TelegramAppBotView,
  type TelegramConnectionSaved,
  type TelegramConnectionView,
  type TelegramTestView,
  type SpendingView,
  type StepTypeView,
  type TriggerDataView,
  type SuggestionStatusName,
  type TeachRecipeRequest,
  type TryRecipeRequest,
  type TeachStartedView,
  type UpdatePipelineRequest,
  type WebhookView,
  type UpdateRuleRequest,
  type AccessGrantChoiceView,
  type AccessLogEntryView,
  type AccessTokenCreateRequest,
  type AccessTokenMadeView,
  type AccessTokenView,
} from "@realentity/storm-shared";
import { query, request, requestText } from "./api";
import type { SaveAnswers } from "./draft-conflict";

/** Every api route the web app uses, typed with the shared DTOs. */
export const api = {
  auth: {
    session: () => request<SessionView>("GET", "/auth/session"),
    login: (body: LoginRequest) => request<SessionView>("POST", "/auth/login", body),
    logout: () => request<void>("POST", "/auth/logout"),
  },
  steps: {
    list: () => request<StepTypeView[]>("GET", "/steps"),
    triggers: () => request<TriggerDataView>("GET", "/steps/triggers"),
  },
  pipelines: {
    list: () => request<PipelineSummaryView[]>("GET", "/pipelines"),
    get: (pipelineId: string) => request<PipelineDetailView>("GET", `/pipelines/${pipelineId}`),
    remove: (pipelineId: string) => request<void>("DELETE", `/pipelines/${pipelineId}`),
    /** M50-T12: one of its own slots made its App's. */
    moveSlotToApp: (pipelineId: string, slot: string) =>
      request<PipelineDetailView>("POST", `/pipelines/${pipelineId}/needs/${encodeURIComponent(slot)}/app`),
    version: (pipelineId: string, version: number) => request<PipelineVersionView>("GET", `/pipelines/${pipelineId}/versions/${version}`),
    /** M72-T10: `bindings`, what was chosen in the selectors a save asked (409), by id. */
    compile: (source: string, pipelineId?: string, bindings?: ReferenceBindings) =>
      request<CompilePipelineResponse>("POST", "/pipelines/compile", { source, pipelineId, ...(bindings ? { bindings } : {}) }),
    /** M77-T3a: `newApp`: a new pipeline's first, in a new App of its own made with its draft. */
    dryRun: (source: string, pipelineId?: string, stopAfter?: string, bindings?: ReferenceBindings, newApp = false) =>
      request<DryRunPipelineResponse>("POST", "/pipelines/dry-run", {
        source,
        pipelineId,
        ...(stopAfter ? { stopAfter } : {}),
        ...(bindings ? { bindings } : {}),
        ...(newApp ? { newApp } : {}),
      }),
    /** M77-T3a: `newApp`: in a new App of its own, made with it (its text names none). */
    create: (source: string, bindings?: ReferenceBindings, newApp = false) =>
      request<PipelineDetailView>("POST", "/pipelines", { source, ...(bindings ? { bindings } : {}), ...(newApp ? { newApp } : {}) }),
    addVersion: (pipelineId: string, source: string, bindings?: ReferenceBindings) =>
      request<PipelineDetailView>("POST", `/pipelines/${pipelineId}/versions`, { source, ...(bindings ? { bindings } : {}) }),
    discardDraft: (pipelineId: string) => request<void>("DELETE", `/pipelines/${pipelineId}/draft`),
    update: (pipelineId: string, body: UpdatePipelineRequest) => request<PipelineDetailView>("PATCH", `/pipelines/${pipelineId}`, body),
    run: (pipelineId: string, dryRun: boolean) => request<RunDetailView>("POST", `/pipelines/${pipelineId}/runs`, { dryRun }),
    /** M50: its slots, its own and its App's, with what fills them. */
    bindings: (pipelineId: string) => request<BindingView[]>("GET", `/pipelines/${pipelineId}/bindings`),
    setBindings: (pipelineId: string, body: BindingsRequest) => request<BindingView[]>("PUT", `/pipelines/${pipelineId}/bindings`, body),
    webhook: (pipelineId: string) => request<{ webhook: WebhookView | null }>("GET", `/pipelines/${pipelineId}/webhook`),
    rotateWebhook: (pipelineId: string) => request<WebhookView>("PUT", `/pipelines/${pipelineId}/webhook`),
    removeWebhook: (pipelineId: string) => request<void>("DELETE", `/pipelines/${pipelineId}/webhook`),
  },
  /** M75-T4: Settings → Outside systems, from the outside requests' log. */
  outsideSystems: {
    list: () => request<OutsideSystemView[]>("GET", "/outside-systems"),
    requests: (connection: string) => request<OutsideRequestView[]>("GET", `/outside-systems/requests${query({ connection })}`),
  },
  runs: {
    list: (filter: Partial<RunFilter> = {}) => request<RunSummaryView[]>("GET", `/runs${query(filter)}`),
    failures: (since: string) => request<FailureCountView>("GET", `/runs/failures${query({ since })}`),
    get: (runId: string) => request<RunDetailView>("GET", `/runs/${runId}`),
    live: (runId: string) => request<LiveView>("GET", `/runs/${runId}/live`),
    takeOver: (runId: string) => request<void>("POST", `/runs/${runId}/takeover`),
    continue: (runId: string) => request<void>("POST", `/runs/${runId}/continue`),
    abort: (runId: string) => request<void>("POST", `/runs/${runId}/abort`),
    retry: (runId: string) => request<RunDetailView>("POST", `/runs/${runId}/retry`),
  },
  /** Runs waiting for the user in the live view. */
  takeovers: () => request<(TakeoverView & { runId: string; pipelineName: string })[]>("GET", "/takeovers"),
  /** A run's file (screenshot, trace, download): an address for <img> or a download link. */
  artifactUrl: (artifactId: string) => `/api/artifacts/${artifactId}`,
  proposals: {
    list: (status: ProposalStatusName = "PENDING_REVIEW") => request<ProposalView[]>("GET", `/proposals${query({ status })}`),
    get: (proposalId: string) => request<ProposalView>("GET", `/proposals/${proposalId}`),
    approve: (proposalId: string, body: Partial<ApproveProposalRequest>) =>
      request<ProposalView>("POST", `/proposals/${proposalId}/approve`, body),
    reject: (proposalId: string, reason?: string) => request<ProposalView>("POST", `/proposals/${proposalId}/reject`, { reason }),
    undoReject: (proposalId: string) => request<ProposalView>("POST", `/proposals/${proposalId}/undo-reject`),
    /** M53: one step's proposals of one run, approved and rejected at once. */
    decideBatch: (body: Partial<DecideBatchRequest>) => request<BatchDecisionView>("POST", "/proposals/batch", body),
  },
  emailAccounts: {
    list: () => request<EmailAccountView[]>("GET", "/email-accounts"),
    create: (body: EmailAccountRequest) => request<EmailAccountView>("POST", "/email-accounts", body),
    update: (emailAccountId: string, body: EmailAccountUpdate) =>
      request<EmailAccountView>("PATCH", `/email-accounts/${emailAccountId}`, body),
    remove: (emailAccountId: string) => request<void>("DELETE", `/email-accounts/${emailAccountId}`),
  },
  credentials: {
    list: () => request<CredentialView[]>("GET", "/credentials"),
    create: (body: CreateCredentialRequest) => request<CredentialView>("POST", "/credentials", body),
    replaceSecret: (credentialId: string, secret: string) =>
      request<CredentialView>("PUT", `/credentials/${credentialId}/secret`, { secret }),
    remove: (credentialId: string) => request<void>("DELETE", `/credentials/${credentialId}`),
  },
  killSwitch: {
    get: () => request<KillSwitchView>("GET", "/kill-switch"),
    set: (engaged: boolean) => request<KillSwitchView>("PUT", "/kill-switch", { engaged }),
  },
  facts: {
    list: () => request<FactView[]>("GET", "/facts"),
    create: (body: FactRequest) => request<FactView>("POST", "/facts", body),
    update: (factId: string, body: FactRequest) => request<FactView>("PUT", `/facts/${factId}`, body),
    remove: (factId: string) => request<void>("DELETE", `/facts/${factId}`),
  },
  topics: {
    list: () => request<TopicView[]>("GET", "/topics"),
    create: (body: TopicRequest) => request<TopicView>("POST", "/topics", body),
    update: (topicId: string, body: TopicUpdateRequest) => request<TopicView>("PUT", `/topics/${topicId}`, body),
    remove: (topicId: string) => request<void>("DELETE", `/topics/${topicId}`),
    addDirection: (topicId: string, body: TopicDirectionRequest) => request<TopicView>("POST", `/topics/${topicId}/directions`, body),
    removeDirection: (topicId: string, directionId: string) => request<TopicView>("DELETE", `/topics/${topicId}/directions/${directionId}`),
    links: (topicId: string) => request<TopicLinkView[]>("GET", `/topics/${topicId}/links`),
    facts: (topicId: string) => request<TopicFactView[]>("GET", `/topics/${topicId}/facts`),
    addFact: (topicId: string, body: TopicFactRequest) => request<TopicFactView>("POST", `/topics/${topicId}/facts`, body),
    changes: (topicId: string) => request<TopicChangeView[]>("GET", `/topics/${topicId}/changes`),
    upkeep: () => request<TopicUpkeepView>("GET", "/topics/upkeep"),
    replies: () => request<TopicUpkeepView>("GET", "/topics/replies"),
    tidy: () => request<TopicUpkeepView>("GET", "/topics/tidy"),
    split: (topicId: string, body: SplitTopicRequest) => request<{ topicId: string }>("POST", `/topics/${topicId}/split`, body),
    merge: (topicId: string, body: MergeTopicRequest) => request<{ disputed: number }>("POST", `/topics/${topicId}/merge`, body),
    sources: (topicId: string) => request<TopicSourceView[]>("GET", `/topics/${topicId}/sources`),
    addSource: (topicId: string, body: TopicSourceRequest) => request<TopicSourceView>("POST", `/topics/${topicId}/sources`, body),
    backfill: (topicId: string) => request<TopicBackfillView | null>("GET", `/topics/${topicId}/backfill`),
    estimateBackfill: (topicId: string, body: TopicBackfillRequest) =>
      request<TopicBackfillView>("POST", `/topics/${topicId}/backfill`, body),
  },
  topicFacts: {
    edit: (topicFactId: string, body: TopicFactRequest) => request<TopicFactView>("PUT", `/topic-facts/${topicFactId}`, body),
    noLongerTrue: (topicFactId: string, body: TopicFactNoLongerTrueRequest) =>
      request<TopicFactView>("POST", `/topic-facts/${topicFactId}/no-longer-true`, body),
    wrong: (topicFactId: string) => request<void>("POST", `/topic-facts/${topicFactId}/wrong`),
    settle: (topicFactId: string) => request<TopicFactView>("POST", `/topic-facts/${topicFactId}/settle`),
    move: (topicFactId: string, topicId: string) => request<TopicFactView>("POST", `/topic-facts/${topicFactId}/move`, { topicId }),
    undo: (topicChangeId: string) => request<void>("POST", `/topic-changes/${topicChangeId}/undo`),
  },
  topicSuggestions: {
    open: () => request<TopicSuggestionView[]>("GET", "/topic-suggestions"),
    accept: (id: string) => request<TopicSuggestionView>("POST", `/topic-suggestions/${id}/accept`),
    dismiss: (id: string) => request<TopicSuggestionView>("POST", `/topic-suggestions/${id}/dismiss`),
  },
  topicBackfills: {
    start: (id: string) => request<TopicBackfillView>("POST", `/topic-backfills/${id}/start`),
    cancel: (id: string) => request<TopicBackfillView>("POST", `/topic-backfills/${id}/cancel`),
    apply: (id: string, body: ApplyTopicBackfillRequest) => request<TopicBackfillView>("POST", `/topic-backfills/${id}/apply`, body),
  },
  topicSources: {
    remove: (topicSourceId: string) => request<void>("DELETE", `/topic-sources/${topicSourceId}`),
    rebuild: (topicSourceId: string) => request<TopicSourceView>("POST", `/topic-sources/${topicSourceId}/rebuild`),
  },
  topicLinks: {
    waiting: () => request<TopicLinkView[]>("GET", "/topic-links/waiting"),
    confirm: (topicLinkId: string) => request<TopicLinkView>("POST", `/topic-links/${topicLinkId}/confirm`),
    reject: (topicLinkId: string) => request<TopicLinkView>("POST", `/topic-links/${topicLinkId}/reject`),
    move: (topicLinkId: string, topicId: string) => request<TopicLinkView>("POST", `/topic-links/${topicLinkId}/move`, { topicId }),
  },
  questions: {
    answer: (questionId: string, answer: string) => request<QuestionView>("POST", `/questions/${questionId}/answer`, { answer }),
  },
  google: {
    status: () => request<GoogleStatusView>("GET", "/google"),
    /** `account`: reconnecting that one; left out, choosing an account at Google (M50-T8). */
    connect: (returnTo?: string, account?: string) =>
      request<{ url: string }>("POST", "/google/connect", { ...(returnTo ? { returnTo } : {}), ...(account ? { account } : {}) }),
    makeDefault: (googleAccountId: string) => request<void>("PUT", `/google/accounts/${googleAccountId}/default`),
    disconnect: (googleAccountId: string) => request<void>("DELETE", `/google/accounts/${googleAccountId}`),
    // M63: Google's OAuth client, Settings → Google.
    client: {
      get: () => request<GoogleClientView>("GET", "/google/client"),
      save: (body: GoogleClientRequest) => request<GoogleClientView>("PUT", "/google/client", body),
      remove: () => request<void>("DELETE", "/google/client"),
    },
  },
  scheduledStarts: {
    list: (pipelineId?: string) =>
      request<ScheduledStartView[]>("GET", `/scheduled-starts${pipelineId ? `?pipelineId=${pipelineId}` : ""}`),
    cancel: (id: string) => request<void>("DELETE", `/scheduled-starts/${id}`),
  },
  costs: {
    get: (days: number) => request<CostsView>("GET", `/costs?days=${days}`),
  },
  /** M68: my data across my Apps: every type, its fields, counts, uses and pipelines. */
  data: {
    types: () => request<DataTypesView>("GET", "/data"),
  },
  health: {
    get: () => request<HealthView>("GET", "/health/checks"),
    /** M79-T3: Check now. */
    checkNow: () => request<SelfCheckRequestView>("POST", "/health/self-check"),
  },
  apps: {
    list: () => request<AppSummaryView[]>("GET", "/apps"),
    get: (appId: string) => request<AppDetailView>("GET", `/apps/${appId}`),
    /** M77-T2b: one of Storm's own Apps, for its page. */
    system: (key: SystemAppKey) => request<SystemAppView>("GET", `/apps/system/${key}`),
    /** M72-T10: `pipelines`, those its buttons run as chosen in the selectors a save asked (409), by id. */
    create: (source: string, pipelines?: ReferenceBindings["pipelines"]) =>
      request<AppDetailView>("POST", "/apps", { source, ...(pipelines ? { bindings: { pipelines } } : {}) }),
    save: (appId: string, source: string, pipelines?: ReferenceBindings["pipelines"]) =>
      request<AppDetailView>("PUT", `/apps/${appId}`, { source, ...(pipelines ? { bindings: { pipelines } } : {}) }),
    /** M72-T7: the saves it can be restored to, what one would change, and one opened as its draft. */
    restorePoints: (appId: string, { offset, limit }: { offset: number; limit: number }) =>
      request<RestoreListView>("GET", `/apps/${appId}/restore?offset=${offset}&limit=${limit}`),
    restorePreview: (appId: string, point: RestoreRequest) => request<RestorePreviewView>("POST", `/apps/${appId}/restore/preview`, point),
    restore: (appId: string, point: RestoreRequest) => request<{ draftId: string }>("POST", `/apps/${appId}/restore`, point),
    /** M50: the App install's slots, shared by its pipelines. */
    bindings: (appId: string) => request<BindingView[]>("GET", `/apps/${appId}/bindings`),
    setBindings: (appId: string, body: BindingsRequest) => request<BindingView[]>("PUT", `/apps/${appId}/bindings`, body),
    /** M66: its uses of other Apps' types, and which of my Apps fills each. */
    uses: (appId: string) => request<AppUseView[]>("GET", `/apps/${appId}/uses`),
    setUses: (appId: string, body: AppUsesRequest) => request<AppUseView[]>("PUT", `/apps/${appId}/uses`, body),
    /** M59-T5: the addresses and hosts from its data that its gates know; one forgotten is new again. */
    approvedTargets: (appId: string) => request<ApprovedTargetView[]>("GET", `/apps/${appId}/approved-targets`),
    forgetApprovedTarget: (appId: string, approvedTargetId: string) => request<void>("DELETE", `/apps/${appId}/approved-targets/${approvedTargetId}`),
    /** M66: a ref's choices through a use: the chosen App's entities. */
    useChoices: (appId: string, name: string) => request<AppUseChoiceView[]>("GET", `/apps/${appId}/uses/${encodeURIComponent(name)}/choices`),
    /** M76-T3: a select's choices on a form (`match`: the form's value of the field it matches). */
    fieldChoices: (appId: string, type: string, field: string, match?: string) =>
      request<AppUseChoiceView[]>(
        "GET",
        `/apps/${appId}/choices/${encodeURIComponent(type)}/${encodeURIComponent(field)}${match ? `?match=${encodeURIComponent(match)}` : ""}`,
      ),
    /** The App itself (`remove` is an entity's); refused while pipelines belong to it. */
    removeApp: (appId: string) => request<void>("DELETE", `/apps/${appId}`),
    /** The App with its pipelines. */
    uninstall: (appId: string) => request<void>("POST", `/apps/${appId}/uninstall`),
    /** Row 50: the example it was installed from, and whether Storm's is newer; then updated from it. */
    example: (appId: string) => request<{ example: AppExampleView | null }>("GET", `/apps/${appId}/example`),
    checkExampleUpdate: (appId: string) => request<ExampleUpdateCheckView>("POST", `/apps/${appId}/example/check`),
    updateFromExample: (appId: string) => request<ExampleUpdateCheckView>("POST", `/apps/${appId}/example/update`),
    /** M72-T10: `pipelines`, those its buttons run as picked in the designer, by id. */
    check: (source: string, appId?: string, pipelines?: ReferenceBindings["pipelines"]) =>
      request<AppCheckView>("POST", "/apps/check", { source, ...(appId ? { appId } : {}), ...(pipelines ? { bindings: { pipelines } } : {}) }),
    preview: (source: string, type: string, appId?: string) =>
      request<AppPreviewView>("POST", "/apps/preview", appId ? { source, type, appId } : { source, type }),
    entities: (appId: string, type: string, q: Partial<EntityQuery> = {}) =>
      request<EntityListView>(
        "GET",
        `/apps/${appId}/types/${encodeURIComponent(type)}/entities${query({ ...q, removed: q.removed ? "true" : undefined })}`,
      ),
    draftType: (body: DraftTypeRequest) => request<DraftTypeView>("POST", "/apps/draft-type", body),
    draftTypeFromSample: (sample: unknown) => request<DraftTypeView>("POST", "/apps/draft-type/sample", { sample }),
    drift: (appId: string) => request<AppDriftView[]>("GET", `/apps/${appId}/drift`),
    map: (appId: string) => request<AppMapView>("GET", `/apps/${appId}/map`),
    addField: (appId: string, type: string, field: string) => request<AppDetailView>("POST", `/apps/${appId}/drift`, { type, field }),
    menu: () => request<AppMenuItem[]>("GET", "/apps/menu"),
    pin: (appId: string, pinned: boolean) => request<void>("PUT", `/apps/${appId}/pinned`, { pinned }),
    /** M72-T7e: paused, or resumed. */
    pause: (appId: string, paused: boolean) => request<AppDetailView>("PUT", `/apps/${appId}/paused`, { paused }),
    /** M72-T7e: what a data action would change, nothing changed; then done, after a yes to that. */
    previewData: (appId: string, action: DataAction) => request<DataActionPreview>("POST", `/apps/${appId}/data/preview`, { action }),
    runData: (appId: string, action: DataAction, expect: DataActionCounts) => request<DataActionPreview>("POST", `/apps/${appId}/data`, { action, expect }),
    page: (appId: string, type: string, q: Partial<AppListQuery> = {}) =>
      request<AppListView>("GET", `/apps/${appId}/pages/${encodeURIComponent(type)}${query(q)}`),
    // M68-T4: the list as CSV (every row its tab, search and filters give), to copy, or its address, to download.
    pageCsv: (appId: string, type: string, q: Partial<AppListQuery> = {}) =>
      requestText(`/apps/${appId}/pages/${encodeURIComponent(type)}${query({ ...q, format: "csv" })}`),
    pageCsvUrl: (appId: string, type: string, q: Partial<AppListQuery> = {}) =>
      `/api/apps/${appId}/pages/${encodeURIComponent(type)}${query({ ...q, format: "csv" })}`,
    /** `days` left out: the page's first period; null: all time. */
    report: (appId: string, type: string, days?: number | null) =>
      request<AppReportView>("GET", `/apps/${appId}/reports/${encodeURIComponent(type)}${query({ days: days === null ? "all" : days })}`),
    entity: (appId: string, type: string, key: string) =>
      request<AppEntityView>("GET", `/apps/${appId}/pages/${encodeURIComponent(type)}/${encodeURIComponent(key)}`),
    add: (appId: string, type: string, values: Record<string, unknown>) =>
      request<AppEntityView>("POST", `/apps/${appId}/pages/${encodeURIComponent(type)}`, { values }),
    /** M46: a file or image for a form's field; the form's save attaches it. */
    upload: (appId: string, type: string, field: string, file: File) => {
      const body = new FormData();
      body.set("type", type);
      body.set("field", field);
      body.set("file", file);
      return request<FileRef>("POST", `/apps/${appId}/files`, body);
    },
    fileUrl: (fileId: string) => `/api/app-files/${fileId}`,
    thumbUrl: (fileId: string) => `/api/app-files/${fileId}/thumb`,
    saveValues: (appId: string, type: string, key: string, values: Record<string, unknown>) =>
      request<AppEntityView>("PUT", `/apps/${appId}/pages/${encodeURIComponent(type)}/${encodeURIComponent(key)}/values`, { values }),
    move: (appId: string, type: string, key: string, to: string) =>
      request<AppEntityView>("PUT", `/apps/${appId}/pages/${encodeURIComponent(type)}/${encodeURIComponent(key)}/stage`, { to }),
    /** M55: `force`: although others point at it (the dialog said which). */
    remove: (appId: string, type: string, key: string, force = false) =>
      request<void>("DELETE", `/apps/${appId}/pages/${encodeURIComponent(type)}/${encodeURIComponent(key)}${force ? "?force=true" : ""}`),
    act: (appId: string, type: string, index: number, key?: string) =>
      request<RunDetailView>("POST", `/apps/${appId}/actions/${encodeURIComponent(type)}/${index}`, key === undefined ? {} : { key }),
  },
  bundles: {
    /** M74-T3: `acronym`, a copy's App's, as the user chose it. */
    check: (text: string, mode?: BundleMode, acronym?: string) => request<BundleCheckView>("POST", "/bundles/check", { text, mode, acronym }),
    /** M40-T2: from an example: kept with its App, for its checklist. */
    save: (text: string, options: { mode?: BundleMode; example?: { id: string; needs: ExampleNeed[] }; acronym?: string } = {}) =>
      request<BundleCheckView>("POST", "/bundles", { text, ...options }),
    exportApp: (appId: string) => request<BundleExportView>("GET", `/bundles/apps/${appId}`),
    exportPipeline: (pipelineId: string) => request<BundleExportView>("GET", `/bundles/pipelines/${pipelineId}`),
  },
  /** M81: Settings → Access tokens: tokens for programs and MCP clients (the public API). */
  accessTokens: {
    list: () => request<AccessTokenView[]>("GET", "/access-tokens"),
    choices: () => request<AccessGrantChoiceView[]>("GET", "/access-tokens/choices"),
    create: (body: AccessTokenCreateRequest) => request<AccessTokenMadeView>("POST", "/access-tokens", body),
    revoke: (accessTokenId: string) => request<AccessTokenView>("POST", `/access-tokens/${accessTokenId}/revoke`),
    remove: (accessTokenId: string) => request<void>("DELETE", `/access-tokens/${accessTokenId}`),
    log: (accessTokenId: string) => request<AccessLogEntryView[]>("GET", `/access-tokens/${accessTokenId}/log`),
  },
  telegram: {
    commands: () => request<TelegramCommandsView>("GET", "/telegram/commands"),
    // M63: the Storm bot, Settings → Telegram.
    connection: {
      get: () => request<TelegramConnectionView>("GET", "/telegram/connection"),
      save: (body: TelegramConnectionRequest) => request<TelegramConnectionSaved>("PUT", "/telegram/connection", body),
      test: () => request<TelegramTestView>("POST", "/telegram/connection/test"),
      remove: () => request<void>("DELETE", "/telegram/connection"),
    },
    /** M80: the App bots (Settings → Telegram → Bots for Apps). */
    bots: {
      list: () => request<TelegramAppBotView[]>("GET", "/telegram/bots"),
      add: (body: TelegramAppBotRequest) => request<TelegramAppBotSaved>("POST", "/telegram/bots", body),
      save: (botId: string, body: TelegramAppBotRequest) => request<TelegramAppBotSaved>("PUT", `/telegram/bots/${botId}`, body),
      test: (botId: string) => request<TelegramTestView>("POST", `/telegram/bots/${botId}/test`),
      remove: (botId: string) => request<void>("DELETE", `/telegram/bots/${botId}`),
    },
  },
  // M62: Settings → AI → Model servers.
  integrations: {
    list: () => request<IntegrationView[]>("GET", "/integrations"),
    create: (body: IntegrationCreate) => request<IntegrationView>("POST", "/integrations", body),
    update: (integrationId: string, body: IntegrationUpdate) => request<IntegrationView>("PATCH", `/integrations/${integrationId}`, body),
    remove: (integrationId: string) => request<void>("DELETE", `/integrations/${integrationId}`),
    test: (integrationId: string, body: { model?: string }) => request<IntegrationTestView>("POST", `/integrations/${integrationId}/test`, body),
  },
  settings: {
    get: () => request<SettingsView>("GET", "/settings"),
    update: (body: SettingsRequest) => request<SettingsView>("PUT", "/settings", body),
    spending: () => request<SpendingView>("GET", "/settings/spending"),
  },
  learning: {
    get: () => request<LearningView>("GET", "/learning"),
    createRule: (body: CreateRuleRequest) => request<RuleView>("POST", "/rules", body),
    updateRule: (ruleId: string, body: UpdateRuleRequest) => request<RuleView>("PATCH", `/rules/${ruleId}`, body),
    deleteRule: (ruleId: string) => request<void>("DELETE", `/rules/${ruleId}`),
    updateSuggestion: (suggestionId: string, status: SuggestionStatusName) =>
      request<void>("PATCH", `/suggestions/${suggestionId}`, { status }),
    reflect: () => request<void>("POST", "/reflection"),
  },
  documents: {
    list: () => request<DocumentView[]>("GET", "/documents"),
    /** M74-T6b2: a new document (its title, an acronym if chosen), or a new file for the one of `acronym`. */
    upload: (document: { title?: string; acronym?: string }, file: File) => {
      const body = new FormData();
      if (document.title) body.append("title", document.title);
      if (document.acronym) body.append("acronym", document.acronym);
      body.append("file", file);
      return request<DocumentView>("POST", "/documents", body);
    },
    remove: (acronym: string) => request<void>("DELETE", `/documents/${encodeURIComponent(acronym)}`),
    /** Any file of the user's documents, by its id (M74-T6b2): an approved payload names the exact one. */
    fileUrl: (documentFileId: string) => `/api/documents/files/${documentFileId}`,
  },
  recipes: {
    list: () => request<RecipeSummaryView[]>("GET", "/recipes"),
    /** M74-T6c2: a recipe by its acronym. */
    get: (acronym: string) => request<RecipeDetailView>("GET", `/recipes/${encodeURIComponent(acronym)}`),
    import: (body: ImportRecipeRequest) => request<RecipeDetailView>("POST", "/recipes", body),
    teach: (body: TeachRecipeRequest) => request<TeachStartedView>("POST", "/recipes/teach", body),
    /** A dry run with the latest version: it reads the list and changes nothing. */
    try: (acronym: string, body: Partial<TryRecipeRequest>) => request<TeachStartedView>("POST", `/recipes/${encodeURIComponent(acronym)}/try`, body),
    /** M11-T3: the agent's fix for the broken latest version, approved (the next version) or discarded. */
    approveFix: (acronym: string) => request<RecipeDetailView>("POST", `/recipes/${encodeURIComponent(acronym)}/fix`),
    discardFix: (acronym: string) => request<RecipeDetailView>("DELETE", `/recipes/${encodeURIComponent(acronym)}/fix`),
  },
  examples: {
    setup: () => request<SetupView>("GET", "/examples/setup"),
    checklist: (appId: string) => request<ChecklistView>("GET", `/examples/apps/${appId}/checklist`),
  },
  builder: {
    /** Without a pipeline: chats about new pipelines, not saved yet. */
    list: (pipelineId?: string, appId?: string) =>
      request<BuilderChatSummaryView[]>("GET", `/builder/chats${query({ pipelineId, appId })}`),
    /** M72-T9: `readOnly`, a question about the pipeline's runs. */
    create: (pipelineId?: string, appId?: string, readOnly?: boolean) =>
      request<BuilderChatView>("POST", "/builder/chats", { pipelineId, appId, ...(readOnly ? { readOnly } : {}) }),
    get: (chatId: string) => request<BuilderChatView>("GET", `/builder/chats/${chatId}`),
    /** M38-T5: from an editor, with what it has open and what the user is on there. */
    send: (chatId: string, text: string, suggestionId?: string, editor?: { source: string; focus?: string }) =>
      request<BuilderChatView>("POST", `/builder/chats/${chatId}/messages`, { text, suggestionId, ...(editor ? { editor } : {}) }),
    save: (chatId: string, messageId: string) => request<BuilderChatView>("POST", `/builder/chats/${chatId}/messages/${messageId}/save`),
    dryRun: (chatId: string, messageId: string) =>
      request<BuilderDryRunResponse>("POST", `/builder/chats/${chatId}/messages/${messageId}/dry-run`),
    /** M72-T2: its App's draft saved; `answers`: what the user said yes to of what it asked (M72-T4). */
    saveApp: (chatId: string, messageId: string, answers: SaveAnswers = {}) =>
      request<BuilderChatView>("POST", `/builder/chats/${chatId}/messages/${messageId}/save-app`, answers),
  },
  /** M72-T2: the App drafts, changed and not saved yet: one per App. */
  appDrafts: {
    list: () => request<AppDraftSummaryView[]>("GET", "/app-drafts"),
    get: (draftId: string) => request<AppDraftView>("GET", `/app-drafts/${draftId}`),
    save: (draftId: string, answers: SaveAnswers = {}) => request<AppDraftView>("POST", `/app-drafts/${draftId}/save`, answers),
    discard: (draftId: string) => request<void>("POST", `/app-drafts/${draftId}/discard`),
    /** A change made by hand (the designer), as the draft's next version. */
    addVersion: (draftId: string, source: string) => request<AppDraftView>("POST", `/app-drafts/${draftId}/versions`, { source }),
  },
};
