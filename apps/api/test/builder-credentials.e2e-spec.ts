import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  acronymFromTitle,
  type AppDetailView,
  type BindingView,
  type BuilderChatView,
  type CredentialView,
} from "@realentity/storm-shared";
import type request from "supertest";
import { callTools, say, ScriptedChat } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const APP = `
title: Ops
types:
  incident:
    key: id
    fields: { id: { type: text } }
needs:
  github: { kind: credential, type: api_key, for: api.github.com, label: "GitHub, to open issues" }
  repository: { kind: text, label: "Repository", example: me/infra }
`;

const ISSUE = `
title: Issue
app: ${acronymFromTitle("Ops")}
trigger: manual
steps:
  - id: issue
    type: http.request
    with:
      method: POST
      url: "https://api.github.com/repos/{{setting.repository}}/issues"
      headers: { Authorization: "Bearer {{cred:github}}" }
      body: { title: Down }
`;

// M50-S1 (its builder half): the LLM never sees a credential's name or value, nor which one fills a slot: only the slot
describe("the builder and credentials (M50)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  const llm = new ScriptedChat();

  beforeAll(async () => {
    api = await createTestApp({ builderLlm: llm });
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    llm.reset();
    await db.client.builderChat.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.credential.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  it("a chat about an App whose slots are filled: the slots in what it is sent, never the credential's name, value or id", async () => {
    const credential = (
      await agent
        .post("/api/credentials")
        .send({ name: "treasury-vault-7731", kind: "API_KEY", allowedHosts: ["api.github.com"], secret: "ghp_s3cret-value-998" })
        .expect(201)
    ).body as CredentialView;
    const app = (await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView;
    await agent
      .put(`/api/apps/${app.appId}/bindings`)
      .send({ github: { credentialId: credential.credentialId }, repository: { text: "acme-private/infra-9" } })
      .expect(200);
    await agent.post("/api/pipelines").send(inApp(ISSUE)).expect(201);
    const bound = (await agent.get(`/api/apps/${app.appId}/bindings`).expect(200)).body as BindingView[];
    expect(bound.map((b) => [b.slot, b.credential?.name ?? b.text ?? null])).toEqual([
      ["github", "treasury-vault-7731"],
      ["repository", "acme-private/infra-9"],
    ]);

    // It reads the App and its runs as well, then answers.
    llm.answer(
      callTools({ name: "read_app", input: { app: app.acronym } }, { name: "list_runs", input: {} }),
      say("It opens a GitHub issue with your github key."),
    );
    const chat = (await agent.post("/api/builder/chats").send({ appId: app.appId }).expect(201)).body as BuilderChatView;
    await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "Which key does it use, and where?" }).expect(200);

    const sent = JSON.stringify(llm.requests);
    expect(llm.requests).toHaveLength(2);
    // What it needs, by slot: there.
    expect(sent).toContain("{{cred:github}}");
    // Which credential and which value fill it: never.
    expect(sent).not.toContain("treasury-vault");
    expect(sent).not.toContain("ghp_s3cret");
    expect(sent).not.toContain(credential.credentialId);
  });
});
