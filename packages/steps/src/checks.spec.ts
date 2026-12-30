import { exampleYaml } from "@realentity/storm-shared/example-files";
import { AppDefinitionSchema, type CompileResult } from "@realentity/storm-shared";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";

const compiler = new PipelineCompiler(defaultCatalog());
const serverOps = AppDefinitionSchema.parse(parseYaml(exampleYaml("apps/server-ops.yaml")));

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

const WHY =
  "a check's address is written in the pipeline, or is exactly a field of mine of an App's data item (a Monitor's url you " +
  "typed: {{item.url}} over data.read's items, or {{trigger.item.url}}), never from emails, pages or other steps";

// M47-U1, S1 (the compiler's half): a check's address is written in the pipeline or typed by the user
describe("checks (M47)", () => {
  it("marks the checks of your Monitors' addresses as the only ones that may reach a private address", () => {
    const result = ok(compiler.compile(parseYaml(exampleYaml("check_monitors.yaml")), { app: serverOps }));
    expect(result.policy.privateHosts).toEqual(["webCheck", "netCheck"]);
  });

  it("takes an address written in the pipeline (public only, at run time) or a field of mine; nothing else", () => {
    const check = (url: string, extra: object[] = [], forEach?: string) =>
      compiler.compile(
        { title: "P", app: "server_ops", steps: [...extra, { id: "check", type: "http.check", ...(forEach ? { forEach } : {}), with: { url } }] },
        { app: serverOps },
      );
    const written = ok(check("https://status.example.org/health"));
    expect(written.policy.privateHosts).toBeUndefined();

    const incidents = { id: "read", type: "data.read", with: { type: "incident" } };
    const monitors = { id: "read", type: "data.read", with: { type: "monitor" } };
    // An Incident's url is written by pipelines (from a webhook's body): never a check's address.
    expect(errorsOf(check("{{item.url}}", [incidents], "{{read.items}}"))).toEqual([`steps[1].with.url: {{item.url}} isn't a field of mine: ${WHY}`]);
    // A Monitor's name is its key, which pipelines write too; its url is mine.
    expect(errorsOf(check("{{item.name}}", [monitors], "{{read.items}}"))).toEqual([`steps[1].with.url: {{item.name}} isn't a field of mine: ${WHY}`]);
    ok(check("{{item.url}}", [monitors], "{{read.items}}"));
    // Built from a field, or from an email: never.
    expect(errorsOf(check("https://{{item.host}}/health", [monitors], "{{read.items}}"))).toEqual([`steps[1].with.url: ${WHY}`]);
    const mail = { id: "mail", type: "email.fetch", with: { mailbox: "INBOX" } };
    expect(errorsOf(check("{{item.text}}", [mail], "{{mail.messages}}"))).toEqual([`steps[1].with.url: {{item.text}} isn't a field of mine: ${WHY}`]);
  });

  it("takes {{trigger.item}}'s field of mine; never a webhook's body", () => {
    const run = (trigger: object, host: string) =>
      compiler.compile({ title: "P", app: "server_ops", trigger, steps: [{ id: "check", type: "net.check", with: { host, kind: "tcp", port: 443 } }] }, { app: serverOps });
    expect(ok(run({ on: "entity.action", type: "monitor" }, "{{trigger.item.host}}")).policy.privateHosts).toEqual(["check"]);
    expect(errorsOf(run({ webhook: "token" }, "{{trigger.body.host}}"))).toEqual([`steps[0].with.host: {{trigger.body.host}} isn't a field of mine: ${WHY}`]);
    expect(errorsOf(run({ on: "entity.changed", type: "incident" }, "{{trigger.item.subject}}"))).toEqual([
      `steps[0].with.host: {{trigger.item.subject}} isn't a field of mine: ${WHY}`,
    ]);
  });

  // What the page must say is the user's, as the address: else a page of theirs could be probed bit by bit
  it("takes match written in the pipeline (as JSONata) or a field of mine; never a webhook's, an email's or a field pipelines write", () => {
    const MATCH =
      "match is written in the pipeline, or is exactly a field of mine of an App's data item ({{item.match}} over " +
      "data.read's items of a type whose field is mine), never from emails, pages, webhooks or other steps: it would " +
      "say what a page of yours holds";
    const monitors = { id: "read", type: "data.read", with: { type: "monitor" } };
    const check = (match: string, trigger: object = { schedule: "*/5 * * * *" }, extra: object[] = [monitors]) =>
      compiler.compile(
        {
          title: "P",
          app: "server_ops",
          trigger,
          steps: [...extra, { id: "check", type: "http.check", forEach: "{{read.items}}", with: { url: "{{item.url}}", match } }],
        },
        { app: serverOps },
      );
    ok(check('status = "ok"'));
    ok(check("{{item.match}}"));
    ok(check(""));
    // Written in the pipeline: JSONata, checked when saved.
    expect(errorsOf(check('status = "ok'))).toEqual(['steps[1].with.match: a JSONata expression (see jsonata.org), e.g. status = "ok"']);
    // A field pipelines write, an expression built around one, a webhook's body: never.
    expect(errorsOf(check("{{item.error}}"))).toEqual([`steps[1].with.match: ${MATCH}`]);
    expect(errorsOf(check('status = "{{item.match}}"'))).toEqual([`steps[1].with.match: ${MATCH}`]);
    expect(errorsOf(check("{{trigger.body.text}}", { webhook: "token" }))).toEqual([`steps[1].with.match: ${MATCH}`]);
    // A HEAD answer has no page.
    const head = compiler.compile(
      { title: "P", app: "server_ops", steps: [{ id: "check", type: "http.check", with: { url: "https://status.example.org/", method: "HEAD", match: 'status = "ok"' } }] },
      { app: serverOps },
    );
    expect(errorsOf(head)).toEqual([expect.stringMatching(/match.*a HEAD answer has no page: match needs GET/)]);
  });
});

// M59-T6: http.fetch reads a Feed's url you typed on its host, as a check reads a Monitor's
describe("an address of mine to read (M59-T6)", () => {
  const newsletter = AppDefinitionSchema.parse(parseYaml(exampleYaml("apps/newsletter.yaml")));
  const fetch = (url: string, extra: object[], forEach?: string) =>
    compiler.compile(
      { title: "P", app: "newsletter", steps: [...extra, { id: "feeds", type: "http.fetch", ...(forEach ? { forEach } : {}), with: { url } }] },
      { app: newsletter },
    );

  it("marks a read of your Feeds' urls; collect-links needs no allowedDomains for them", () => {
    const collect = ok(compiler.compile(parseYaml(exampleYaml("collect_links.yaml")), { app: newsletter }));
    expect(collect.policy.ownHosts).toEqual(["feeds"]);
    expect(collect.policy.allowedDomains).toEqual([]);
    expect(ok(fetch("{{item.url}}", [{ id: "read", type: "data.read", with: { type: "feed" } }], "{{read.items}}")).policy.ownHosts).toEqual(["feeds"]);
  });

  it("anything else is read as before, on allowedDomains only", () => {
    // A Link's url is written by pipelines (from emails and feeds): not mine.
    expect(ok(fetch("{{item.url}}", [{ id: "read", type: "data.read", with: { type: "link" } }], "{{read.items}}")).policy.ownHosts).toBeUndefined();
    // Built from a field of mine: not exactly it.
    expect(ok(fetch("{{item.url}}?x=1", [{ id: "read", type: "data.read", with: { type: "feed" } }], "{{read.items}}")).policy.ownHosts).toBeUndefined();
    const mail = { id: "mail", type: "email.fetch", with: { mailbox: "INBOX" } };
    expect(ok(fetch("{{item.text}}", [mail], "{{mail.messages}}")).policy.ownHosts).toBeUndefined();
  });
});

// M71: a Shop's page you typed is read on its host (examples/apps/prices.yaml), as http.fetch reads a Feed's; M78: by page.data.
describe("a shop's page of mine to read (M71)", () => {
  const prices = AppDefinitionSchema.parse(parseYaml(exampleYaml("apps/prices.yaml")));
  const read = (type: string, url: string) =>
    compiler.compile(
      {
        title: "P",
        app: "prices",
        steps: [
          { id: "shops", type: "data.read", with: { type } },
          { id: "price", type: "page.data", forEach: "{{shops.items}}", with: { url } },
        ],
      },
      { app: prices },
    );

  it("marks the read of a Shop's url; Check prices needs no allowedDomains", () => {
    const check = ok(compiler.compile(parseYaml(exampleYaml("prices")), { app: prices }));
    expect([check.policy.ownHosts, check.policy.allowedDomains]).toEqual([["read"], []]);
    expect(ok(read("shop", "{{item.url}}")).policy.ownHosts).toEqual(["price"]);
  });

  it("an Offer's url (a pipeline wrote it) or a url built from a Shop's is read on allowedDomains only", () => {
    expect(ok(read("offer", "{{item.url}}")).policy.ownHosts).toBeUndefined();
    expect(ok(read("shop", "{{item.url}}?ref=storm")).policy.ownHosts).toBeUndefined();
    expect(errorsOf(read("shop", "https://shop.example/p/7"))).toEqual(["steps[1].with.url: shop.example isn't in policy.allowedDomains: add it there to read from it"]);
  });
});
