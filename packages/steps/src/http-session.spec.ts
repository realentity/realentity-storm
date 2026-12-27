import { AppDefinitionSchema, type AppDefinition, type CompileResult } from "@realentity/storm-shared";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";

const compiler = new PipelineCompiler(defaultCatalog());

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

/** An App with an account of mine (its app password encrypted) and releases a pipeline writes. */
const posts: AppDefinition = AppDefinitionSchema.parse({
  title: "Posts",
  types: {
    bluesky: {
      mine: true,
      key: "handle",
      fields: { handle: { type: "text", required: true }, app_password: { type: "text", encrypted: true, required: true } },
    },
    release: { key: "url", fields: { url: { type: "url", required: true }, title: { type: "text" } } },
  },
});

const SESSION = "https://bsky.social/xrpc/com.atproto.server.createSession";
const POST = "https://bsky.social/xrpc/com.atproto.repo.createRecord";

/** The account read, as Announcements does (data.map of data.read's items), then the session's steps. */
const pipeline = (steps: Record<string, unknown>[], domains = ["bsky.social"]) =>
  compiler.compile(
    {
      title: "Post",
      app: "posts",
      policy: { allowedDomains: domains },
      steps: [
        { id: "accounts", type: "data.read", with: { type: "bluesky", limit: 1 } },
        { id: "account", type: "data.map", with: { from: "{{accounts.items}}", expression: "$[0]" } },
        { id: "releases", type: "data.read", with: { type: "release", limit: 5 } },
        ...steps,
      ],
    },
    { app: posts },
  );

const session = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "session",
  type: "http.session",
  with: { url: SESSION, body, keep: ["accessJwt"], ...extra },
});
const login = session({ identifier: "{{account.value.handle}}", password: "{{account.value.app_password}}" });
const post = (headers: Record<string, string>, body: Record<string, unknown> = { text: "Hello" }) => ({
  id: "post",
  type: "http.request",
  with: { method: "POST", url: POST, headers, body },
});

// M59-T8: http.session, a login whose answer is sealed: it sends only what the user typed, and its token goes only
// into a request's headers or query
describe("http.session (M59-T8)", () => {
  it("logs in with what is mine and a secret; its kept fields are sealed, sent in a request's headers", () => {
    const compiled = ok(pipeline([login, post({ Authorization: "Bearer {{session.accessJwt}}" })]));
    expect(compiled.definition.steps.map((s) => s.type)).toEqual(["data.read", "data.map", "data.read", "http.session", "gate.act", "http.request"]);
    // Over data.read's items of a type of mine: a field of mine, and the encrypted field the secret.
    ok(
      pipeline([
        { ...session({ identifier: "{{item.handle}}", password: "{{item.app_password}}" }), forEach: "{{accounts.items}}" },
      ]),
    );
    // A credential in headers is a secret too; a setting is what you typed.
    ok(pipeline([session({ identifier: "{{setting.handle}}" }, { headers: { Authorization: "Bearer {{cred:bluesky}}" } })]));
    // Over the items of a data.map of only what is mine.
    const list = { id: "list", type: "data.map", with: { from: "{{accounts.items}}", expression: "[$]" } };
    ok(pipeline([list, { ...session({ identifier: "{{item.handle}}", password: "{{item.app_password}}" }), forEach: "{{list.items}}" }]));
  });

  it("refuses outside data, another step's output and LLM text in what it sends", () => {
    expect(errorsOf(pipeline([session({ identifier: "{{releases.items}}", password: "{{account.value.app_password}}" })]))).toEqual([
      "steps[3].with.body: {{releases.items}} isn't yours: http.session sends only what you typed (literals, fields of a type of mine, an encrypted field or a credential), never outside data, another step's output or LLM text",
    ]);
    const draft = { id: "draft", type: "llm.generate", with: { instruction: "A name" } };
    expect(errorsOf(pipeline([draft, session({ identifier: "{{draft.text}}", password: "{{account.value.app_password}}" })]))).toEqual([
      expect.stringContaining("steps[4].with.body: {{draft.text}} isn't yours"),
    ]);
    // A data.map of outside data isn't mine.
    const shaped = { id: "shaped", type: "data.map", with: { from: "{{releases.items}}", expression: "$[0]" } };
    expect(errorsOf(pipeline([shaped, session({ identifier: "{{shaped.value.title}}", password: "{{account.value.app_password}}" })]))).toEqual([
      expect.stringContaining("steps[4].with.body: {{shaped.value.title}} isn't yours"),
    ]);
    // M73-T4: nor one of what is mine and outside data together; nor an item over outside data, though it is an item.
    const mixed = { id: "mixed", type: "data.map", with: { from: { me: "{{accounts.items}}", news: "{{releases.items}}" }, expression: "me[0]" } };
    expect(errorsOf(pipeline([mixed, session({ identifier: "{{mixed.value.handle}}", password: "{{account.value.app_password}}" })]))).toEqual([
      expect.stringContaining("steps[4].with.body: {{mixed.value.handle}} isn't yours"),
    ]);
    expect(
      errorsOf(pipeline([{ ...session({ identifier: "{{item.title}}", password: "{{account.value.app_password}}" }), forEach: "{{releases.items}}" }])),
    ).toEqual([expect.stringContaining("steps[3].with.body: {{item.title}} isn't yours")]);
  });

  it("is a login: refused without a secret", () => {
    expect(errorsOf(pipeline([session({ identifier: "me.bsky.social", password: "literal" })]))).toEqual([
      "steps[3].with.body: http.session is a login: it needs a secret in body or headers (an encrypted field, a credential field or {{cred:name}}); a request that changes something is http.request, behind its gate",
    ]);
  });

  it("reads only hosts the pipeline names", () => {
    expect(errorsOf(pipeline([login], ["example.com"]))).toEqual([
      "steps[3].with.url: bsky.social isn't in policy.allowedDomains: add it there to read from it",
    ]);
  });

  it("its token goes only into a request's headers or query, and only its kept fields are there", () => {
    const token = "{{session.accessJwt}}";
    const refused = "is a session's token: it goes only in http.request's or http.fetch's headers or query, to the host that gave it";
    expect(errorsOf(pipeline([login, post({}, { token })]))).toEqual([`steps[4].with.body: {{session.accessJwt}} ${refused}`]);
    const llm = { id: "draft", type: "llm.generate", with: { instruction: "Hi", context: token } };
    expect(errorsOf(pipeline([login, llm]))).toEqual(expect.arrayContaining([`steps[4].with.context: {{session.accessJwt}} ${refused}`]));
    const save = { id: "save", type: "data.save", with: { type: "release", items: [{ url: "https://bsky.app/x", title: token }] } };
    expect(errorsOf(pipeline([login, save]))).toEqual(expect.arrayContaining([`steps[4].with.items: {{session.accessJwt}} ${refused}`]));
    ok(pipeline([login, { id: "read", type: "http.fetch", with: { url: "https://bsky.social/xrpc/app.bsky.actor.getProfile", query: { token } } }]));
    // The email, the refresh token: not kept, so not there.
    expect(errorsOf(pipeline([login, post({ Authorization: "Bearer {{session.refreshJwt}}" })]))).toEqual([
      expect.stringContaining("steps[4].with.headers: {{session.refreshJwt}}"),
    ]);
  });
});
