import { exampleApps, examplePipelineFiles, exampleYaml } from "@realentity/storm-shared/example-files";
import { appAcronym, readAppSource, systemAppDefinition, systemAppOfAcronym, type CompileResult, type CompiledDefinition } from "@realentity/storm-shared";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CORE_STEPS, defaultCatalog, type StepDefinition } from "./catalog";
import { PipelineCompiler } from "./compiler";

/** Stand-ins for the side-effect steps later milestones add (email.send, browser.fillAndSubmit). */
const TEST_STEPS: StepDefinition[] = [
  {
    type: "test.send",
    description: "sends a message",
    sideEffect: true,
    saasSafe: true,
    targets: { to: "recipient" },
    input: z.object({ to: z.union([z.string(), z.array(z.string())]), body: z.string() }),
    output: z.object({ messageId: z.string() }),
  },
  {
    type: "test.submit",
    description: "submits a form",
    sideEffect: true,
    saasSafe: false,
    targets: { url: "domain" },
    acceptsCredentials: true,
    input: z.object({ url: z.string(), fields: z.record(z.string(), z.unknown()).default({}), files: z.array(z.string()).default([]) }),
    output: z.object({ confirmation: z.string() }),
  },
  {
    type: "test.search",
    description: "returns jobs",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ query: z.string() }),
    output: z.object({ items: z.array(z.object({ title: z.string(), applyUrl: z.string(), recruiter: z.string() })), total: z.number() }),
  },
];

/** Hand-written pipelines, ready to paste into the web app. */

const compiler = new PipelineCompiler(defaultCatalog().with(...TEST_STEPS));

/** M77-T4: the example Job Search App, whose Jobs the docs' job pipelines save into (collections are retired). */
const JOB_SEARCH = () => readAppSource(exampleYaml("apps/job-search.yaml"));

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

const pipeline = (steps: object[], extra: object = {}): object => ({ title: "Test", steps, ...extra });
const ids = (definition: CompiledDefinition): string[] => definition.steps.map((s) => s.id);

describe("PipelineCompiler", () => {
  it("compiles the README job-search pipeline from YAML, inserting no gate where one is authored", () => {
    const result = ok(
      compiler.compileText(`
title: Daily .NET job search
trigger: { schedule: "0 8 * * 1-5", tz: Europe/Sofia }
steps:
  - id: search
    type: test.search
    with: { query: "senior .NET" }
  - id: dedupe
    type: data.dedupe
    with: { from: "{{search.items}}", key: applyUrl }
  - id: filter
    type: llm.classify
    with: { items: "{{dedupe.items}}", instruction: "Exclude recruitment agencies." }
  - id: score
    type: llm.score
    with: { items: "{{filter.kept}}", against: profile, top: 10 }
  - id: shortlist
    type: gate.review
    with: { items: "{{score.top}}" }
  - id: prepare
    type: llm.generate
    forEach: "{{shortlist.selected}}"
    with: { instruction: "Write a cover letter", context: "{{item}}" }
  - id: approve
    type: gate.act
    forEach: "{{shortlist.selected}}"
    with: { for: apply }
  - id: apply
    type: test.submit
    forEach: "{{shortlist.selected}}"
    with: { url: "{{item.applyUrl}}", fields: { letter: "{{prepare.text}}" } }
limits:
  test.submit: 10/day
`),
    );
    expect(ids(result.definition)).toEqual(["search", "dedupe", "filter", "score", "shortlist", "prepare", "approve", "apply"]);
    expect(result.definition.trigger).toEqual({ schedule: "0 8 * * 1-5", tz: "Europe/Sofia" });
    expect(result.policy.provenance).toEqual([{ stepId: "apply", field: "url", kind: "domain", source: "item.applyUrl" }]);
    expect(result.warnings).toEqual([]);
  });

  // M2-U1
  describe("catalog", () => {
    it("tells which pipelines need the headed browser", () => {
      const headed = defaultCatalog().with({ ...TEST_STEPS[1], type: "test.headed", headed: true });
      expect(headed.needsHeaded([{ type: "llm.generate" }, { type: "test.headed" }])).toBe(true);
      expect(headed.needsHeaded([{ type: "llm.generate" }, { type: "unknown.step" }])).toBe(false);
    });

    it("compiles a list read with a recipe, its new items' own pages read for more (docs/capabilities.md, browser.details)", () => {
      ok(
        compiler.compileText(
          `
title: Jobs with descriptions
app: job_search
steps:
  - id: search
    type: browser.extract
    with: { recipes: [jobs_search], params: { category: net } }
  - id: fresh
    type: data.save
    with: { items: "{{search.items}}", type: job }
  - id: more
    type: browser.details
    with: { recipe: jobs_search, items: "{{fresh.added}}", maxItems: 30 }
`,
          { app: JOB_SEARCH() },
        ),
      );
      expect(errorsOf(compiler.compile(pipeline([{ id: "more", type: "browser.details", with: { recipe: "jobs_search", items: [], maxItems: 500 } }])))).toEqual([
        expect.stringMatching(/^steps\[0\]\.with\.maxItems: /),
      ]);
    });

    // M84-T2 (G11): a 4xx read as an answer; never a 5xx, nor the credential's or the rate limit's statuses
    it("takes http.fetch's answerStatuses of 4xx only, never 401, 403, 407 or 429", () => {
      const fetch = (answerStatuses: unknown) =>
        compiler.compile(
          pipeline([{ id: "free", type: "http.fetch", with: { url: "https://rdap.example.com/domain/x.example", answerStatuses } }], {
            policy: { allowedDomains: ["rdap.example.com"] },
          }),
        );
      ok(fetch([404]));
      ok(fetch([404, 410]));
      for (const refused of [[500], [401], [403], [407], [429], [399], [], [404.5]]) {
        expect([refused, errorsOf(fetch(refused))]).toEqual([refused, [expect.stringMatching(/^steps\[0\]\.with\.answerStatuses/)]]);
      }
      expect(errorsOf(fetch([429])).join()).toContain("401, 403, 407 and 429 say the credential or the rate limit");
      expect(errorsOf(fetch([503])).join()).toContain("only a 4xx can be an answer");
    });

    it("compiles the walkthrough's pipeline (docs/recipes.md)", () => {
      const guide = readFileSync(join(__dirname, "../../../docs/recipes.md"), "utf8");
      const pipelines = [...guide.matchAll(/```yaml\r?\n(title:[\s\S]*?)```/g)].map((match) => match[1]);
      expect(pipelines).toHaveLength(1);
      ok(compiler.compileText(pipelines[0], { app: JOB_SEARCH() }));
    });

    it("rejects unknown step types", () => {
      expect(errorsOf(compiler.compile(pipeline([{ id: "a", type: "shell.exec", with: { cmd: "rm -rf /" } }])))).toEqual([
        'steps[0].type: unknown step type "shell.exec"',
      ]);
    });

    it("refuses a retired step type with what to write instead (email.draftFollowUp: email.draftReply's nudge)", () => {
      const nudge = { id: "a", type: "email.draftFollowUp", with: { message: "{{trigger.item}}" } };
      expect(errorsOf(compiler.compile(pipeline([nudge])))).toEqual([
        "steps[0].type: no longer a step type: a follow-up is email.draftReply with an instruction asking for one (message: " +
          "{{item.message}}, instruction: A short, friendly nudge in two or three sentences.)",
      ]);
    });

    it("refuses shop.product with what to write instead (M78: page.data, the offer chosen in data.map)", () => {
      expect(errorsOf(compiler.compile(pipeline([{ id: "a", type: "shop.product", with: { url: "https://shop.example/p" } }])))).toEqual([
        "steps[0].type: no longer a step type: read the page with page.data (types: [Product, ProductGroup]), choose the offer " +
          "from its data with data.map (the Prices App's offered and chosen steps), and read a page without data with llm.extract on its text",
      ]);
    });

    it("rejects unknown parameters and missing required ones", () => {
      const errors = errorsOf(compiler.compile(pipeline([{ id: "a", type: "llm.generate", with: { prompt: "x" } }])));
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^steps\[0\]\.with\.prompt: unknown parameter for llm\.generate/),
          "steps[0].with.instruction: is required",
        ]),
      );
    });

    it("refuses a retired parameter with what to write instead (M77-T4: collections)", () => {
      expect(errorsOf(compiler.compile(pipeline([{ id: "a", type: "data.dedupe", with: { from: [], key: "id", againstCollection: "seen" } }])))).toEqual([
        "steps[0].with.againstCollection: no longer a parameter of data.dedupe: collections are retired: dedupe against a type of the pipeline's App (againstType: <its type>)",
      ]);
      // data.save saves into a type only: it is required.
      expect(errorsOf(compiler.compile(pipeline([{ id: "a", type: "data.save", with: { items: [] } }])))).toEqual(["steps[0].with.type: is required"]);
    });

    it("validates literal values against the step's schema", () => {
      const errors = errorsOf(
        compiler.compile(
          pipeline([
            { id: "s", type: "test.search", with: { query: "x" } },
            { id: "a", type: "llm.score", with: { items: "{{s.items}}", against: "p", top: 0 } },
          ]),
        ),
      );
      expect(errors).toEqual([expect.stringMatching(/^steps\[1\]\.with\.top: /)]);
    });

    it("rejects unknown top-level keys, bad ids, bad triggers and limits", () => {
      const errors = errorsOf(
        compiler.compile({
          title: "x",
          run: "now",
          trigger: { schedule: "every day", tz: "Mars/Olympus" },
          steps: [{ id: "Bad.Id", type: "llm.generate", with: { instruction: "x" } }],
          limits: { "llm.generate": "lots" },
        }),
      );
      expect(errors.join("\n")).toMatch(/run/);
      expect(errors.join("\n")).toMatch(/trigger/);
      expect(errors.join("\n")).toMatch(/steps\[0\]\.id/);
      expect(errors.join("\n")).toMatch(/limits/);
    });

    it("rejects rate limits on unknown and non-side-effect step types", () => {
      const steps = [{ id: "a", type: "llm.generate", with: { instruction: "x" } }];
      expect(errorsOf(compiler.compile({ ...pipeline(steps), limits: { "llm.generate": "5/day", "mail.send": "5/day" } }))).toEqual([
        "limits.llm.generate: only side-effect steps have rate limits",
        'limits.mail.send: unknown step type "mail.send"',
      ]);
    });

    it("rejects duplicate step ids and reserved ids", () => {
      const step = { type: "llm.generate", with: { instruction: "x" } };
      expect(
        errorsOf(
          compiler.compile(
            pipeline([
              { id: "a", ...step },
              { id: "a", ...step },
            ]),
          ),
        ),
      ).toEqual(['steps[1].id: "a" is used by an earlier step']);
      expect(errorsOf(compiler.compile(pipeline([{ id: "item", ...step }])))).toEqual(["steps[0].id: is reserved"]);
    });

    it("reports invalid YAML", () => {
      expect(errorsOf(compiler.compileText("name: [unclosed"))[0]).toMatch(/^: Not valid YAML/);
    });
  });

  // M2-U2
  describe("references", () => {
    const search = { id: "search", type: "test.search", with: { query: "x" } };

    it("rejects references to missing or later steps", () => {
      expect(errorsOf(compiler.compile(pipeline([{ id: "a", type: "llm.summarize", with: { content: "{{nope.items}}" } }])))).toEqual([
        'steps[0].with.content: {{nope.items}} refers to "nope", which is not an earlier step',
      ]);
      expect(
        errorsOf(compiler.compile(pipeline([{ id: "a", type: "llm.summarize", with: { content: "{{search.items}}" } }, search])))[0],
      ).toMatch(/not an earlier step/);
    });

    it("rejects references to fields the output doesn't have", () => {
      expect(
        errorsOf(compiler.compile(pipeline([search, { id: "a", type: "llm.summarize", with: { content: "{{search.results}}" } }]))),
      ).toEqual(['steps[1].with.content: {{search.results}}: the output has no field "results" (fields: items, total)']);
    });

    it("rejects type mismatches for whole-value references", () => {
      expect(
        errorsOf(compiler.compile(pipeline([search, { id: "a", type: "data.dedupe", with: { from: "{{search.total}}", key: "k" } }]))),
      ).toEqual(["steps[1].with.from: expects list of object but {{search.total}} is number"]);
    });

    it("allows references embedded in text for string fields only", () => {
      ok(compiler.compile(pipeline([search, { id: "a", type: "notify.telegram", with: { text: "Found {{search.total}} jobs" } }])));
      expect(
        errorsOf(compiler.compile(pipeline([search, { id: "a", type: "data.dedupe", with: { from: "x {{search.items}}", key: "k" } }])))[0],
      ).toMatch(/text with references is a string/);
    });

    it("resolves {{item}} only inside forEach, against the list's element type", () => {
      ok(
        compiler.compile(
          pipeline([search, { id: "a", type: "notify.telegram", forEach: "{{search.items}}", with: { text: "{{item.title}}" } }]),
        ),
      );
      expect(
        errorsOf(compiler.compile(pipeline([search, { id: "a", type: "notify.telegram", with: { text: "{{item.title}}" } }])))[0],
      ).toMatch(/only available in a step with forEach/);
      expect(
        errorsOf(
          compiler.compile(
            pipeline([search, { id: "a", type: "notify.telegram", forEach: "{{search.items}}", with: { text: "{{item.salary}}" } }]),
          ),
        )[0],
      ).toMatch(/the item has no field "salary"/);
    });

    it("requires forEach to be a list", () => {
      expect(
        errorsOf(
          compiler.compile(pipeline([search, { id: "a", type: "notify.telegram", forEach: "{{search.total}}", with: { text: "x" } }])),
        ),
      ).toEqual(["steps[1].forEach: {{search.total}} is a number, not a list"]);
    });

    it("gives aligned per-item values to steps over the same list, and lists to others", () => {
      const each = { forEach: "{{search.items}}" };
      const gen = { id: "gen", type: "llm.generate", ...each, with: { instruction: "x" } };
      // same list: {{gen.text}} is a string
      ok(compiler.compile(pipeline([search, gen, { id: "n", type: "notify.telegram", ...each, with: { text: "{{gen.text}}" } }])));
      // outside the forEach: {{gen.text}} is a list of strings
      expect(
        errorsOf(compiler.compile(pipeline([search, gen, { id: "n", type: "notify.telegram", with: { text: "{{gen.text}}" } }]))),
      ).toEqual(["steps[2].with.text: expects string but {{gen.text}} is list of string"]);
    });
  });

  // M2-U3, M2-U4
  describe("gates", () => {
    const send = { id: "send", type: "test.send", with: { to: "me@example.com", body: "hi" } };

    it("inserts a gate before an ungated side-effect step", () => {
      const result = ok(compiler.compile(pipeline([send])));
      expect(result.definition.steps).toEqual([{ id: "sendGate", type: "gate.act", with: { for: "send" }, autoInserted: true }, send]);
      expect(result.warnings[0]?.message).toMatch(/inserted gate "sendGate"/);
    });

    it("leaves authored gates alone", () => {
      const result = ok(compiler.compile(pipeline([{ id: "ok", type: "gate.act", with: { for: "send" } }, send])));
      expect(ids(result.definition)).toEqual(["ok", "send"]);
      expect(result.warnings).toEqual([]);
    });

    it("re-inserts the gate when a new version removes it (gates can't be removed)", () => {
      const v1 = ok(compiler.compile(pipeline([send])));
      const withoutGate = { ...v1.definition, steps: v1.definition.steps.filter((s) => s.type !== "gate.act") };
      expect(ids(ok(compiler.compile(withoutGate)).definition)).toEqual(["sendGate", "send"]);
    });

    it("gives the inserted gate the side-effect step's forEach", () => {
      const result = ok(
        compiler.compile(
          pipeline([
            { id: "search", type: "test.search", with: { query: "x" } },
            { id: "apply", type: "test.submit", forEach: "{{search.items}}", with: { url: "{{item.applyUrl}}" } },
          ]),
        ),
      );
      expect(result.definition.steps[1]).toMatchObject({ id: "applyGate", forEach: "{{search.items}}", with: { for: "apply" } });
    });

    it("avoids id collisions for inserted gates", () => {
      const result = ok(compiler.compile(pipeline([{ id: "sendGate", type: "llm.generate", with: { instruction: "x" } }, send])));
      expect(ids(result.definition)).toEqual(["sendGate", "sendGate2", "send"]);
    });

    it.each([
      [[send, { id: "g", type: "gate.act", with: { for: "send" } }], /the gate must come before "send"/],
      [[{ id: "g", type: "gate.act", with: { for: "nope" } }, send], /"nope" is not a step/],
      [
        [
          { id: "x", type: "llm.generate", with: { instruction: "x" } },
          { id: "g", type: "gate.act", with: { for: "x" } },
        ],
        /has no side effect/,
      ],
      [
        [{ id: "g1", type: "gate.act", with: { for: "send" } }, { id: "g2", type: "gate.act", with: { for: "send" } }, send],
        /already has a gate/,
      ],
    ])("rejects misplaced gates (%#)", (steps, message) => {
      expect(errorsOf(compiler.compile(pipeline(steps))).join("\n")).toMatch(message);
    });

    it("rejects a gate over different items than its step", () => {
      const steps = [
        { id: "search", type: "test.search", with: { query: "x" } },
        { id: "g", type: "gate.act", with: { for: "apply" } },
        { id: "apply", type: "test.submit", forEach: "{{search.items}}", with: { url: "{{item.applyUrl}}" } },
      ];
      expect(errorsOf(compiler.compile(pipeline(steps))).join("\n")).toMatch(/same items/);
    });

    it("rejects a gate placed before steps its action depends on (it couldn't show the payload)", () => {
      const steps = [
        { id: "g", type: "gate.act", with: { for: "send" } },
        { id: "draft", type: "llm.generate", with: { instruction: "x" } },
        { id: "send", type: "test.send", with: { to: "me@example.com", body: "{{draft.text}}" } },
      ];
      expect(errorsOf(compiler.compile(pipeline(steps))).join("\n")).toMatch(/"send" uses draft, which run after the gate/);
    });

    it("never retries side-effect steps", () => {
      expect(errorsOf(compiler.compile(pipeline([{ ...send, retries: 2 }])))).toEqual([
        "steps[0].retries: side-effect steps are never retried automatically",
      ]);
    });
  });

  // M67-I1: found by running the recorded answers: `count: 1` beside a reference compiled, and its first run refused it
  it("checks a value's literal parts even when another part of it is a reference; only those wait for the run", () => {
    const fetch = (query: Record<string, unknown>) =>
      compiler.compile({
        title: "Geo",
        trigger: { on: "flow.later" },
        policy: { allowedDomains: ["geo.example.org"] },
        steps: [{ id: "geo", type: "http.fetch", with: { url: "https://geo.example.org/search", query } }],
      });
    expect(errorsOf(fetch({ name: "{{trigger.data.place}}", count: ["1"] }))).toEqual([expect.stringMatching(/^steps\[0\]\.with\.query\.count: .*string/)]);
    ok(fetch({ name: "{{trigger.data.place}}", count: "1" }));
    ok(fetch({ name: "{{trigger.data.place}}", count: 1 }));
    // A reference where text goes is the runner's to check, once resolved.
    ok(fetch({ name: "{{trigger.data.place}}", count: "{{trigger.data.count}}" }));
  });

  // M2-U5
  it("classifies every catalog step that takes files as a side effect", () => {
    // M46: an App entity's stored file, read inside Storm (file.read's text) or shown to the model as any content is
    // (llm.extract's files); neither uploads anything anywhere. M71: email.attachments reads an email's, as email.fetch
    // reads the email.
    const readsStoredFiles = new Set(["file.read", "llm.extract", "email.attachments"]);
    for (const step of [...CORE_STEPS, ...TEST_STEPS]) {
      if (readsStoredFiles.has(step.type)) continue;
      const takesFiles = Object.keys(step.input.shape).some((field) => /files?|attachments?|uploads?/i.test(field));
      if (takesFiles) expect({ type: step.type, sideEffect: step.sideEffect }).toEqual({ type: step.type, sideEffect: true });
    }
  });

  describe("policy", () => {
    it("adds literal targets to the static lists and references to provenance", () => {
      const result = ok(
        compiler.compile(
          pipeline(
            [
              { id: "search", type: "test.search", with: { query: "x" } },
              { id: "mail", type: "test.send", with: { to: ["Boss@Example.com", "{{search.items}}"], body: "x" } },
              { id: "form", type: "test.submit", with: { url: "https://jobs.example.org/apply?id={{search.total}}" } },
              { id: "each", type: "test.send", forEach: "{{search.items}}", with: { to: "{{item.recruiter}}", body: "hello" } },
            ],
            { policy: { allowedDomains: ["dev.bg"], allowedRecipients: [] } },
          ),
        ),
      );
      expect(result.policy.allowedRecipients).toEqual(["boss@example.com"]);
      expect(result.policy.allowedDomains).toEqual(["dev.bg", "jobs.example.org"]);
      expect(result.policy.provenance).toEqual([
        { stepId: "mail", field: "to", kind: "recipient", source: "search.items" },
        { stepId: "each", field: "to", kind: "recipient", source: "item.recruiter" },
      ]);
    });

    it.each([
      [{ to: "Dear {{x.y}}", body: "b" }, "test.send", /literal address or a single reference/],
      [{ to: "not-an-email", body: "b" }, "test.send", /not an email address/],
      [{ url: "https://{{x.host}}/apply" }, "test.submit", /host of a target URL must be literal/],
      [{ url: "ftp://example.com" }, "test.submit", /not an http\(s\) URL/],
      [{ url: "{{cred:linkedin}}" }, "test.submit", /credential can't be a target/],
      [{ to: "{{draft.text}}", body: "b" }, "test.send", /recipient can't come from LLM output/],
    ])("rejects unsafe targets %#", (input, type, message) => {
      const steps = [
        { id: "x", type: "test.search", with: { query: "q" } },
        { id: "draft", type: "llm.generate", with: { instruction: "q" } },
        { id: "s", type, with: input },
      ];
      expect(errorsOf(compiler.compile(pipeline(steps))).join("\n")).toMatch(message);
    });
  });

  // M10: the form's address is the page's, not the LLM's: it may be fillAndSubmit's target; LLM-written fields may not
  it("takes a form's address from browser.mapForm as a target, never its LLM-written text", () => {
    const steps = (url: string) => [
      { id: "map", type: "browser.mapForm", with: { url: "https://ats.example.org/jobs/7", cv: "cv_main" } },
      { id: "apply", type: "browser.fillAndSubmit", with: { url, fields: "{{map.fields}}", files: "{{map.files}}" } },
    ];
    const result = ok(compiler.compile(pipeline(steps("{{map.formUrl}}"))));
    expect(ids(result.definition)).toEqual(["map", "applyGate", "apply"]);
    expect(result.policy.provenance).toEqual([{ stepId: "apply", field: "url", kind: "domain", source: "map.formUrl" }]);
    expect(errorsOf(compiler.compile(pipeline(steps("{{map.notes}}")))).join("\n")).toMatch(/domain can't come from LLM output/);
  });

  // M11-T2, M11-S3 (compile time): browser.agent sends nothing itself; browser.submit always gets its gate
  it("puts a gate between browser.agent and browser.submit; the target is the agent's start address, never its text", () => {
    const steps = (url: string) => [
      { id: "agent", type: "browser.agent", with: { url: "https://careers.example.org/jobs/3", goal: "Apply", documents: ["cv_main"] } },
      {
        id: "send",
        type: "browser.submit",
        with: { url, actions: "{{agent.actions}}", files: "{{agent.files}}", submit: "{{agent.submit}}" },
      },
    ];
    const result = ok(compiler.compile(pipeline(steps("{{agent.url}}"))));
    expect(ids(result.definition)).toEqual(["agent", "sendGate", "send"]);
    expect(result.policy.provenance).toEqual([{ stepId: "send", field: "url", kind: "domain", source: "agent.url" }]);
    expect(errorsOf(compiler.compile(pipeline(steps("{{agent.pageUrl}}")))).join("\n")).toMatch(/domain can't come from LLM output/);
  });

  // M4-T4, M4-S2 (compile time)
  describe("email", () => {
    const REPLIES = (to: string) => `
title: Recruiter replies
trigger: { schedule: "*/15 * * * *", tz: Europe/Sofia }
steps:
  - id: fetch
    type: email.fetch
  - id: triage
    type: email.classify
    with: { messages: "{{fetch.messages}}", instruction: "Recruiters or clients writing to me personally" }
  - id: draft
    type: email.draftReply
    forEach: "{{triage.kept}}"
    with: { message: "{{item}}", instruction: "Reply briefly; offer a call" }
  - id: send
    type: email.send
    forEach: "{{triage.kept}}"
    with:
      to: "${to}"
      subject: "{{draft.subject}}"
      body: "{{draft.body}}"
      inReplyTo: "{{item.messageId}}"
      references: "{{item.references}}"
`;

    it("compiles fetch → classify → draft → gate → send, the recipient bound to the fetched sender", () => {
      const result = ok(compiler.compileText(REPLIES("{{item.from}}")));
      expect(ids(result.definition)).toEqual(["fetch", "triage", "draft", "sendGate", "send"]);
      expect(result.policy.provenance).toEqual([{ stepId: "send", field: "to", kind: "recipient", source: "item.from" }]);
    });

    it.each(["{{draft.subject}}", "{{triage.results}}"])("refuses a recipient written by an LLM step (%s)", (to) => {
      expect(errorsOf(compiler.compileText(REPLIES(to))).join("\n")).toMatch(/recipient can't come from LLM output/);
    });

    // M4-T6: the hand-written pipelines in /examples stay valid.
    // M30: a pipeline of an App compiles against the App's definition in its file.
    const apps = exampleApps().map((source) => readAppSource(source));
    it("has the examples of Storm's own Apps among them (M77-T2: examples/system)", () => {
      expect(examplePipelineFiles()).toEqual(expect.arrayContaining(["daily-digest.yaml", "topic-replies.yaml", "topic-tidy.yaml", "topic-upkeep.yaml"]));
    });

    it.each(examplePipelineFiles())("the example %s compiles", (file) => {
      const text = exampleYaml(file);
      const named = /^app: (.+)$/m.exec(text)?.[1]?.trim() ?? "";
      // M77-T2: one of Storm's own Apps' compiles against its definition (no types).
      const system = systemAppOfAcronym(named);
      const app = system ? systemAppDefinition(system) : apps.find((a) => named === appAcronym(a));
      const result = ok(compiler.compileText(text, app ? { app } : {}));
      // M44: the reply pipeline sorts by topic first, and gates the send.
      if (file === "topic-replies.yaml") {
        expect(ids(result.definition)).toEqual(["fetch", "triage", "topics", "draft", "sendGate", "send"]);
        expect(result.policy).toEqual({
          allowedDomains: [],
          allowedRecipients: [],
          provenance: [{ stepId: "send", field: "to", kind: "recipient", source: "item.from" }],
        });
      }
    });

    it("type-checks fields of fetched emails", () => {
      expect(errorsOf(compiler.compileText(REPLIES("{{item.sender}}"))).join("\n")).toMatch(/has no field "sender"/);
    });
  });

  describe("credentials", () => {
    it("allows {{cred:…}} only in steps that accept credentials", () => {
      ok(
        compiler.compile(
          pipeline([{ id: "s", type: "test.submit", with: { url: "https://example.com", fields: { password: "{{cred:example}}" } } }]),
        ),
      );
      expect(
        errorsOf(compiler.compile(pipeline([{ id: "g", type: "llm.generate", with: { instruction: "Use {{cred:example}}" } }]))),
      ).toEqual([
        "steps[0].with.instruction: llm.generate can't receive credentials ({{cred:…}}); they never reach the LLM or notifications",
      ]);
      expect(errorsOf(compiler.compile(pipeline([{ id: "n", type: "notify.telegram", with: { text: "{{cred:example}}" } }])))[0]).toMatch(
        /can't receive credentials/,
      );
    });

    it("a step's credential input takes a reference its slot can hold: no dot, at most 40 characters", () => {
      const open = (credential: string) =>
        pipeline([{ id: "o", type: "browser.open", with: { url: "https://jobs.example.com", login: { credential } } }]);
      const query = (connection: string) => pipeline([{ id: "q", type: "db.query", with: { connection, sql: "SELECT 1" } }]);
      ok(compiler.compile(open("{{cred:jobs-bg}}")));
      ok(compiler.compile(query(`{{ cred:${"a".repeat(40)} }}`)));
      for (const reference of ["{{cred:jobs.bg}}", `{{cred:${"a".repeat(41)}}}`]) {
        const slot = `${reference} is not a valid credential slot (lowercase letters, digits, _ or -)`;
        expect(errorsOf(compiler.compile(open(reference)))).toEqual([`steps[0].with.login: ${slot}`]);
        expect(errorsOf(compiler.compile(query(reference)))).toEqual([`steps[0].with.connection: ${slot}`]);
      }
    });
  });

  describe("triggers (M12-T1/T2)", () => {
    const after = { on: "run.finished", pipeline: "jobs" };
    const tell = (text: string) => [{ id: "n", type: "notify.telegram", with: { text } }];

    // M74-T2c2: another pipeline by its acronym (another App's: app/pipeline), never by its title.
    it("names the pipeline a run.finished or a flow.later starts by its acronym", () => {
      ok(compiler.compile(pipeline(tell("x"), { trigger: { on: "run.finished", pipeline: "job_search/jobs" } })));
      const errors = (trigger: unknown) => errorsOf(compiler.compile(pipeline(tell("x"), { trigger }))).join("; ");
      expect(errors({ on: "run.finished", pipeline: "Jobs daily" })).toMatch(/trigger.*a pipeline's acronym/);
      const starting = (target: string) => compiler.compile(pipeline([{ id: "l", type: "flow.later", with: { pipeline: target, after: "1d" } }]));
      const later = (target: string) => errorsOf(starting(target)).join("; ");
      ok(starting("follow_up"));
      ok(starting("job_search/follow_up"));
      expect(later("Follow up")).toMatch(/pipeline: a pipeline's acronym/);
      expect(later("a/b/c")).toMatch(/pipeline: a pipeline's acronym/);
    });

    it("accepts event and webhook triggers and rejects unknown events and filters", () => {
      ok(compiler.compile(pipeline(tell("x"), { trigger: after })));
      ok(compiler.compile(pipeline(tell("x"), { trigger: { on: "email.classified", label: ["recruiter"] } })));
      ok(compiler.compile(pipeline(tell("x"), { trigger: { on: "recipe.broken" } })));
      ok(compiler.compile(pipeline(tell("x"), { trigger: { webhook: "hmac-sha256" } })));
      for (const trigger of [{ on: "file.changed" }, { on: "application.status" }, { on: "view.action" }, { on: "email.classified", label: [] }, { webhook: "basic" }]) {
        expect(errorsOf(compiler.compile(pipeline(tell("x"), { trigger }))).join("\n")).toMatch(/trigger/);
      }
    });

    it("type-checks {{trigger.*}} against the event's data, and refuses it without an event or webhook", () => {
      ok(compiler.compile(pipeline(tell("{{trigger.pipeline}}: {{trigger.summary}}"), { trigger: after })));
      ok(compiler.compile(pipeline(tell("{{trigger.body.ref}}"), { trigger: { webhook: "token" } })));
      expect(errorsOf(compiler.compile(pipeline(tell("{{trigger.job.title}}"), { trigger: after })))).toEqual([
        expect.stringMatching(/^steps\[0\]\.with\.text: \{\{trigger\.job\.title\}\}: .*"job"/),
      ]);
      expect(errorsOf(compiler.compile(pipeline(tell("{{trigger.summary}}"))))).toEqual([
        "steps[0].with.text: {{trigger.summary}} is only available in a pipeline triggered by an event or a webhook",
      ]);
    });

    it("lets an email's own address be a target, never a webhook body or a run's outputs", () => {
      const reply = ok(
        compiler.compile(
          pipeline([{ id: "send", type: "test.send", with: { to: "{{trigger.message.from}}", body: "Thanks" } }], {
            trigger: { on: "email.classified", label: ["recruiter"] },
          }),
        ),
      );
      expect(reply.policy.provenance).toEqual([{ stepId: "send", field: "to", kind: "recipient", source: "trigger.message.from" }]);
      const fromBody = pipeline([{ id: "send", type: "test.send", with: { to: "{{trigger.body.email}}", body: "x" } }], { trigger: { webhook: "token" } });
      expect(errorsOf(compiler.compile(fromBody))).toEqual([
        "steps[0].with.to: {{trigger.body.email}} can't be a target: a webhook's body is written by whoever calls it",
      ]);
      const fromOutputs = pipeline([{ id: "send", type: "test.send", with: { to: "{{trigger.outputs.write}}", body: "x" } }], { trigger: after });
      expect(errorsOf(compiler.compile(fromOutputs))).toEqual([expect.stringMatching(/can't be a target: only an email's own addresses/)]);
    });

    it("reserves the id trigger", () => {
      expect(errorsOf(compiler.compile(pipeline([{ id: "trigger", type: "notify.telegram", with: { text: "x" } }])))).toEqual([
        "steps[0].id: is reserved",
      ]);
    });
  });

  describe("inputs and conditions (M13)", () => {
    const fetch = (url: unknown, allowed: string[] = ["github.com"]) =>
      pipeline([{ id: "fetch", type: "http.fetch", with: { [Array.isArray(url) ? "urls" : "url"]: url } }], { policy: { allowedDomains: allowed } });

    it("lets http.fetch read only literal hosts on policy.allowedDomains", () => {
      ok(compiler.compile(fetch("https://github.com/nodejs/node/releases.atom")));
      ok(compiler.compile(fetch(["https://github.com/a/b/releases.atom", "https://api.github.com/x"], ["github.com", "*.github.com"])));
      expect(errorsOf(compiler.compile(fetch("https://www.postgresql.org/news.rss")))).toEqual([
        "steps[0].with.url: www.postgresql.org isn't in policy.allowedDomains: add it there to read from it",
      ]);
      expect(errorsOf(compiler.compile(fetch(["https://github.com/a", "https://evil.test/b"])))).toEqual([
        "steps[0].with.urls[1]: evil.test isn't in policy.allowedDomains: add it there to read from it",
      ]);
      // An address built from a reference is checked as it is read (its host, every redirect), not here.
      const built = pipeline(
        [
          { id: "first", type: "http.fetch", with: { url: "https://github.com/a" } },
          { id: "then", type: "http.fetch", with: { url: "https://elsewhere.test/{{first.text}}" } },
        ],
        { policy: { allowedDomains: ["github.com"] } },
      );
      ok(compiler.compile(built));
    });

    it("checks when's reference, and gives an inserted gate the same when", () => {
      const steps = [
        { id: "search", type: "test.search", with: { query: "dotnet" } },
        { id: "send", type: "test.send", when: "{{search.items}}", with: { to: "ana@acme.test", body: "{{search.total}} jobs" } },
      ];
      const compiled = ok(compiler.compile(pipeline(steps)));
      expect(compiled.definition.steps.find((s) => s.id === "sendGate")).toMatchObject({ when: "{{search.items}}", autoInserted: true });
      expect(errorsOf(compiler.compile(pipeline([{ ...steps[0], when: "{{nothing.items}}" }])))).toEqual([
        'steps[0].when: {{nothing.items}} refers to "nothing", which is not an earlier step',
      ]);
      expect(errorsOf(compiler.compile(pipeline([{ ...steps[0], when: "search.items" }])))[0]).toMatch(/^steps\[0\]\.when: a single reference/);
    });
  });

  // M29-U1
  describe("data.map and data.alert", () => {
    const steps = (expression: string, alert: object = { below: 10 }) =>
      pipeline([
        { id: "search", type: "test.search", with: { query: "x" } },
        { id: "shape", type: "data.map", with: { from: "{{search.items}}", expression } },
        { id: "cold", type: "data.alert", with: { items: "{{shape.items}}", key: "place", value: "min", ...alert } },
      ]);

    it("refuses an expression that isn't JSONata when the pipeline is saved, not on its first run", () => {
      ok(compiler.compile(steps('{ "place": "Sofia", "min": $min(total) }')));
      expect(errorsOf(compiler.compile(steps('{ "place": "Sofia", "min": $min(total) ')))).toEqual([
        "steps[1].with.expression: a JSONata expression (see jsonata.org)",
      ]);
    });

    it("takes {{ in an expression as a reference: an object inside an object needs a space", () => {
      expect(errorsOf(compiler.compile(steps('$map(items, function($i) {{ "x": $i }})')))[0]).toMatch(/^steps\[1\]\.with\.expression: \{\{"x": \$i\}\} refers to/);
    });

    it("M29-T5: http.fetch takes {{cred:…}} in headers and query only; a header the connection sets is refused", () => {
      const fetch = (extra: object, url = "https://api.example.com/v1/me") =>
        pipeline([{ id: "me", type: "http.fetch", with: { url, ...extra } }], { policy: { allowedDomains: ["api.example.com"] } });
      ok(compiler.compile(fetch({ headers: { Authorization: "Bearer {{cred:github}}" }, query: { appid: "{{cred:weather}}" } })));
      expect(errorsOf(compiler.compile(fetch({}, "https://api.example.com/v1/me?key={{cred:github}}")))).toEqual([
        "steps[0].with.url: http.fetch takes credentials ({{cred:…}}) only in headers and query",
      ]);
      expect(errorsOf(compiler.compile(fetch({ headers: { Host: "evil.test" } })))[0]).toMatch(/^steps\[0\]\.with\.headers: not host/);
      expect(errorsOf(compiler.compile(fetch({ headers: { "Bad Header": "x" } })))[0]).toMatch(/^steps\[0\]\.with\.headers: header names are letters/);
    });

    it("M58-T2: a header whose value the data doesn't have isn't sent", () => {
      const input = defaultCatalog().get("http.request")!.input;
      const parsed = input.parse({ method: "POST", url: "https://hooks.example.com/restart", headers: { Authorization: undefined, Accept: "application/json" } });
      expect(parsed).toMatchObject({ headers: { Accept: "application/json" } });
      expect(Object.keys((parsed as { headers: object }).headers)).toEqual(["Accept"]);
    });

    it("M73-T3: a query's number or true/false from the data goes as its text; a list, an object or nothing is refused", () => {
      for (const [type, extra] of [["http.fetch", {}], ["http.request", { method: "POST" }]] as const) {
        const input = defaultCatalog().get(type)!.input;
        const call = (query: object) => ({ ...extra, url: "https://api.example.com/forecast", query });
        expect((input.parse(call({ latitude: 38.72, longitude: -9.14, daily: true, name: "Lisbon" })) as { query: object }).query).toEqual({
          latitude: "38.72",
          longitude: "-9.14",
          daily: "true",
          name: "Lisbon",
        });
        expect(input.safeParse(call({ latitude: [38.72] })).success).toBe(false);
        expect(input.safeParse(call({ place: { lat: 1 } })).success).toBe(false);
        expect(input.safeParse(call({ name: undefined })).error?.issues[0].message).toBe("Invalid input: expected string, received undefined");
      }
    });

    it("M29-T6: http.request waits at an inserted gate; its literal host joins the allowed domains; keys only in headers and query", () => {
      const request = (url: string, extra: object = {}) =>
        pipeline([{ id: "issue", type: "http.request", with: { method: "POST", url, body: { title: "x" }, ...extra } }]);
      const compiled = ok(compiler.compile(request("https://api.github.com/repos/me/app/issues", { headers: { Authorization: "Bearer {{cred:github}}" } })));
      expect(ids(compiled.definition)).toEqual(["issueGate", "issue"]);
      expect(compiled.policy.allowedDomains).toContain("api.github.com");
      expect(errorsOf(compiler.compile(request("https://api.github.com/{{cred:github}}/issues")))).toContain(
        "steps[0].with.url: http.request takes credentials ({{cred:…}}) only in headers and query",
      );
    });

    it("takes either below or above, with clearAt on the normal side", () => {
      const input = defaultCatalog().get("data.alert")!.input;
      const base = { items: [], key: "place", value: "min" };
      expect(input.safeParse({ ...base, below: 10, clearAt: 12 }).success).toBe(true);
      expect(input.safeParse({ ...base, above: 3, clearAt: 1.5 }).success).toBe(true);
      expect(input.safeParse(base).success).toBe(false);
      expect(input.safeParse({ ...base, below: 10, above: 20 }).success).toBe(false);
      expect(input.safeParse({ ...base, below: 10, clearAt: 8 }).success).toBe(false);
      expect(input.safeParse({ ...base, above: 3, clearAt: 4 }).success).toBe(false);
    });
  });

});
