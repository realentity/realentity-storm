import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type ChatRequest, type ChatResponse, type LlmChat } from "@realentity/storm-llm";
import { type PipelineSummaryView } from "@realentity/storm-shared";
import { readFileSync } from "node:fs";
import type request from "supertest";
import { loadCases, RECORDINGS, type SavedRun } from "../evals/builder.eval";
import { runCase } from "../evals/builder-run";
import { RecordedChat } from "../evals/recorded-chat";
import { createTestApp, type TestApp } from "./support/test-app";

jest.setTimeout(120_000);

/** The model of the case being run; what it was sent, kept. */
class CaseChat implements LlmChat {
  current: LlmChat | null = null;
  readonly sent: ChatRequest[] = [];
  send(request: ChatRequest): Promise<ChatResponse> {
    if (!this.current) return Promise.reject(new Error("No case is being run"));
    this.sent.push(request);
    return this.current.send(request);
  }
}

const recordings = JSON.parse(readFileSync(RECORDINGS, "utf8")) as SavedRun[];
const cases = loadCases();

// M72-T10: every recorded answer replayed on the engine, as a chat runs it: its case's workspace set up through the api,
// what the user says sent to the chat, the model answering as it did then; the chat's answers judged as the eval does.
// A change to the engine (its guards, its check, what it is sent) that a good answer no longer gets through fails here.
describe("the builder's recorded answers, on the engine (M72-T10)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  const llm = new CaseChat();

  beforeAll(async () => {
    api = await createTestApp({ builderLlm: llm });
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    llm.current = null;
    llm.sent.length = 0;
    await db.client.builderChat.deleteMany();
    await db.client.appDraft.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  /** The first message of the user's the model was sent, whole. */
  const told = () => JSON.stringify(llm.sent[0].messages.at(-1));
  const run = async (part: string) => {
    const c = cases.find((k) => k.name.includes(part))!;
    llm.current = new RecordedChat(recordings.find((r) => r.name === c.name)!);
    expect((await runCase(c, agent)).problems).toEqual([]);
  };

  it("a case's workspace is set up as it says: the App it has, without what it leaves out; what the chat is about; the designer's draft", async () => {
    await run("looked up");
    const pipelines = ((await agent.get("/api/pipelines").expect(200)).body as PipelineSummaryView[]).map((p) => p.name).sort();
    expect(pipelines).toEqual(["Tasks · Due"]);
    expect(told()).toContain("<apps>");
    expect(told()).not.toContain("<current_app");

    await db.client.app.deleteMany();
    await db.client.pipeline.deleteMany();
    llm.sent.length = 0;
    await run("designer and chat");
    expect(told()).toContain("<current_app");
    expect(told()).toMatch(/<editor_draft>[\s\S]*My to-dos, by when they are due/);

    await db.client.pipeline.deleteMany();
    llm.sent.length = 0;
    await run("check every 30 minutes");
    expect(told()).toContain("<current_pipeline");
  });

  it("an answer that failed is the case's error", async () => {
    llm.current = { send: () => Promise.reject(new Error("The model is down")) };
    const c = cases.find((k) => k.name.includes("speaking"))!;
    expect((await runCase(c, agent)).problems).toContainEqual(expect.stringMatching(/^error: The builder could not be reached: The model is down/));
  });

  it.each(recordings.map((r) => [r.name, r] as const))("%s", async (name, recording) => {
    llm.current = new RecordedChat(recording);
    const run = await runCase(cases.find((c) => c.name === name)!, agent);
    expect(run.problems).toEqual([]);
  });
});
