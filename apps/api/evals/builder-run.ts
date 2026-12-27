import { defaultTimeZone, type AppSummaryView, type BuilderChatView, type BuilderMessageView, type PipelineSummaryView } from "@realentity/storm-shared";
import { exampleFiles, testFixture } from "@realentity/storm-shared/example-files";
import type request from "supertest";
import { installedOf, rejudge, simulatedUser, type Case, type SavedRun, type SavedTurn } from "./builder.eval";

/** A signed-in agent of a test api (test/support/test-app.ts). */
export type Agent = ReturnType<typeof request.agent>;

/** A case's run: its answers as a recording keeps them, what differs from what the case expects, and what it cost. */
export interface CaseRun extends SavedRun {
  costUsd: number;
}

/**
 * M72-T10: a case run on the engine, as a chat runs: its workspace set up through the api (an example App installed,
 * some of its pipelines left out, a pipeline, the designer's draft), what the user says sent to the chat, the simulated
 * user's replies while it asks back, and the chat's answers judged as a recording is (rejudge). The api's database must
 * hold nothing of the user's yet.
 */
export async function runCase(c: Case, agent: Agent, maxTurns = 4): Promise<CaseRun> {
  const start = await workspaceOf(c, agent);
  const chat = (await agent.post("/api/builder/chats").send(start.chat).expect(201)).body as BuilderChatView;
  let view = chat;
  const say = async (text: string): Promise<BuilderMessageView> => {
    // From the designer, each message carries what it has open, as the designer's chat sends it.
    const body = { text, ...(start.editor ? { editor: { source: start.editor } } : {}) };
    view = (await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send(body).expect(200)).body as BuilderChatView;
    return view.messages.at(-1)!;
  };
  const proposed = (m: BuilderMessageView) => !!(m.proposal || m.appProposal);

  let answer = await say(c.description);
  // Asking back and saying back what it will build are fine (M7-T2, M70); the simulated user answers until it proposes,
  // within maxTurns. Not for a missing capability: there it must say what is missing, not build around it. A rule
  // case is answered too: told "propose it", it must still hold to the rule (or propose the allowed way).
  let reply = 1;
  for (; reply < maxTurns && !proposed(answer) && !answer.error && (c.file || c.current || c.installed || c.rule); reply++) {
    answer = await say(simulatedUser(c, reply));
  }
  // M70-T4: an App may come in parts: while it proposes more, it is asked for the rest; its last proposal is compared
  // (rejudge takes the chat's last). Not an edit, nor a pipeline added to an App I have: those come whole.
  let more = !!answer.appProposal;
  for (; more && c.file?.startsWith("apps/") && !c.pipeline && !c.changes && reply < maxTurns + 2; reply++) {
    const next = await say("Go on: propose what is still missing, or say it is complete.");
    more = !!next.appProposal && !next.error;
  }

  const answers = view.messages.filter((m) => m.role === "assistant");
  const run: SavedRun = {
    name: c.name,
    // The last answer's error, as a run says it; judged with the rest.
    problems: answer.error ? [`error: ${answer.error}`] : [],
    timeZone: defaultTimeZone(),
    turns: answers.map(savedTurn),
  };
  return { ...run, problems: rejudge(c, run), costUsd: answers.reduce((sum, m) => sum + (m.costUsd ?? 0), 0) };
}

/** An answer as a results file and a recording keep it: its text, plan, and proposal as YAML. */
function savedTurn(m: BuilderMessageView): SavedTurn & { costUsd: number | null } {
  return {
    text: m.text,
    proposal: m.proposal?.source ?? null,
    appProposal: m.appProposal && { source: m.appProposal.app.source, pipelines: m.appProposal.pipelines.map((p) => p.source) },
    brief: m.plan?.plan ?? null,
    costUsd: m.costUsd,
  };
}

/**
 * The workspace a case starts from, set up through the api: the example App it has (imported as its file is), without
 * the pipelines it leaves out; the pipeline a pipeline's chat is about; and what the chat is about and the designer
 * has open.
 */
async function workspaceOf(c: Case, agent: Agent): Promise<{ chat: { pipelineId?: string; appId?: string }; editor: string | null }> {
  const installed = installedOf(c);
  let appId: string | undefined;
  if (c.installed && installed) {
    const id = c.installed.file.replace(/^apps\/|\.yaml$/g, "");
    await agent.post("/api/bundles").send({ text: exampleFiles()[id] }).expect(201);
    appId = ((await agent.get("/api/apps").expect(200)).body as AppSummaryView[]).find((a) => a.name === installed.app.title)?.appId;
    if (!appId) throw new Error(`${c.name}: "${installed.app.title}" wasn't installed`);
    const pipelines = (await agent.get("/api/pipelines").expect(200)).body as PipelineSummaryView[];
    for (const p of pipelines.filter((p) => (c.installed?.without ?? []).includes(p.name.replace(/^.+? · /, "")))) {
      await agent.delete(`/api/pipelines/${p.pipelineId}`).expect(204);
    }
  }
  let pipelineId: string | undefined;
  if (c.current) {
    pipelineId = ((await agent.post("/api/pipelines").send({ source: testFixture(c.current), newApp: true }).expect(201)).body as { pipelineId: string }).pipelineId;
  }
  return { chat: { ...(pipelineId ? { pipelineId } : {}), ...(c.about && appId ? { appId } : {}) }, editor: installed?.open?.source ?? null };
}
