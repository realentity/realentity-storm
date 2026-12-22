import { createPrismaConnection, recipes as recipeResources } from "@realentity/storm-db";
import { ReadFailure } from "@realentity/storm-shared";
import { type StepDefinition } from "@realentity/storm-steps";
import { z } from "zod";

/**
 * Steps only the browser tests have. The catalog's first real side-effect step (email.send) arrives in M4, and these
 * stand in for it: the api compiles against them, the worker runs them. Nothing leaves the machine.
 */
export const RECRUITERS = [
  { title: "Senior .NET", recruiter: "ana@acme.test" },
  { title: "Lead .NET", recruiter: "bob@other.test" },
];

export const TEST_STEPS: StepDefinition[] = [
  {
    type: "test.search",
    description: "Finds two job posts (test data).",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ query: z.string() }),
    output: z.object({ items: z.array(z.object({ title: z.string(), recruiter: z.string(), query: z.string() })) }),
  },
  {
    type: "test.send",
    description: "Sends a message (test: records it, sends nothing).",
    sideEffect: true,
    saasSafe: true,
    targets: { to: "recipient" },
    input: z.object({ to: z.string(), body: z.string() }),
    output: z.object({ sentTo: z.string(), sentBody: z.string() }),
  },
  {
    type: "test.wait",
    description: "Waits a while (test: a slow step).",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ ms: z.number().int().min(0).max(30_000) }),
    output: z.object({ waited: z.number() }),
  },
  // M73-T5: a step in the headed browser, to watch in the live view, take over, or be asked for help.
  {
    type: "test.headed",
    description: "Works a page in the headed browser (test: a checkout page, nothing opened).",
    sideEffect: false,
    saasSafe: true,
    headed: true,
    input: z.object({ seconds: z.number().int().min(1).max(60), needs: z.string().optional() }),
    output: z.object({ handedBack: z.boolean() }),
  },
];

/**
 * The worker side: implementations of TEST_STEPS (the shape of the worker's StepExecutor), and stand-ins for catalog
 * steps that would reach a real site: browser.fillAndSubmit and browser.submit answer with what they were asked to send,
 * http.fetch with two made-up releases.
 */
/** A made-up curve25519 public key (any 32 bytes are one) and its id, as GitHub's secrets/public-key answers. */
export const GITHUB_PUBLIC_KEY = { key_id: "e2e-key-1", key: Buffer.alloc(32, 7).toString("base64") };

/** db.query's calls so far, by pipeline. */
const queried = new Map<string, number>();

export const TEST_EXECUTORS = [
  // M40-E1: the starter example reads public release feeds; here, two releases of the first feed, whatever it asks.
  {
    type: "http.fetch",
    execute: async (input: Record<string, unknown>, context?: { requested?: (report: Record<string, unknown>) => Promise<void> }) => {
      const source = String((input.urls as string[] | undefined)?.[0] ?? input.url);
      // M75-T4: reported for the outside requests' log, as the real step reports it.
      const url = new URL(source);
      const report = (status: number | null, failureKind: string | null) =>
        context?.requested?.({ connection: url.origin, method: "GET", path: url.pathname, status, failureKind, durationMs: 12, using: [] });
      // M75-T3: a host that isn't there can't be reached, as the real step says.
      if (url.hostname.endsWith(".invalid")) {
        await report(null, "connection");
        throw new ReadFailure("connection", `${source}: getaddrinfo ENOTFOUND`);
      }
      await report(200, null);
      // M73-T6: GitHub (Lockbox's Sync): a made-up public key to seal secrets to, and one variable there already.
      if (url.hostname === "api.github.com") {
        if (url.pathname.endsWith("/secrets/public-key")) return { items: [], json: GITHUB_PUBLIC_KEY, text: "", documents: [] };
        const page = url.searchParams.get("page") ?? "1";
        return { items: page === "1" ? [{ name: "LOG_LEVEL", value: "debug" }] : [], json: null, text: "", documents: [] };
      }
      const items = [1, 2].map((n) => ({
        id: `${source}#v${n}.0.0`,
        title: `v${n}.0.0`,
        url: `${source.replace(/\.atom$/, "")}/tag/v${n}.0.0`,
        published: `2026-11-0${n}T09:00:00Z`,
        summary: `Release ${n}`,
        source,
      }));
      return { items, json: null, text: "", documents: [] };
    },
  },
  // M73-T6: the example Apps' databases, by what they ask, each pipeline's calls in turn. Tables: its two tables, a
  // hundred orders more each time. Server ops' checks: trouble, then fine, then the database out of reach.
  {
    type: "db.query",
    execute: (input: Record<string, unknown>, context: { pipelineId: string }) => {
      const sql = String(input.sql);
      const n = (queried.get(context.pipelineId) ?? 0) + 1;
      queried.set(context.pipelineId, n);
      const rows = (items: Record<string, unknown>[]) => Promise.resolve({ items, rows: items.length, truncated: false, columns: Object.keys(items[0] ?? {}) });
      if (/FROM orders\s+UNION ALL SELECT 'users'/.test(sql)) return rows([{ name: "orders", rows: 1000 + 100 * n }, { name: "users", rows: 250 }]);
      if (sql.includes("Orders stuck for 30 minutes")) {
        if (n >= 3) return Promise.reject(new ReadFailure("connection", "connect ECONNREFUSED db.example.org:5432"));
        return rows([{ name: "Orders stuck for 30 minutes", value: n === 1 ? 3 : 0 }, { name: "Jobs failed in the last hour", value: 0 }]);
      }
      return Promise.reject(new Error(`db.query: no answer for this query in the browser tests: ${sql.slice(0, 60)}`));
    },
  },
  // M47-E1: the browser stack has no Telegram; a message is taken as sent.
  {
    type: "notify.telegram",
    execute: () => Promise.resolve({ sent: true }),
  },
  // M47-E1: checks that reach nothing: an address with "down" in it is down, any other up in 42 ms.
  {
    type: "http.check",
    execute: (input: Record<string, unknown>) => Promise.resolve(check(String(input.url), { status: String(input.url).includes("down") ? 503 : 200, certExpires: "2027-01-31", certDays: 78 })),
  },
  {
    type: "net.check",
    execute: (input: Record<string, unknown>) => Promise.resolve(check(String(input.host))),
  },
  // A recipe's Try: two postings for any search, and the redesigned page for the query "redesigned" (reading a real
  // list is the worker's tests', against a local job board).
  {
    type: "browser.extract",
    execute: (input: Record<string, unknown>) => {
      const recipe = String((input.recipes as string[])[0]);
      const query = String((input.params as Record<string, string>).query ?? "");
      if (query === "redesigned") return Promise.reject(new Error(`Recipe ${recipe} v1 doesn't match the page: "article.job" matched nothing`));
      const items = [1, 2].map((n) => ({ url: `https://example.org/jobs/${query}-${n}`, title: `${query} developer ${n}`, source: recipe }));
      return Promise.resolve({ items, pages: 2 });
    },
  },
  // A recipe's detail fields: a description for each item's page.
  {
    type: "browser.details",
    execute: (input: Record<string, unknown>) => {
      const items = (input.items as Record<string, string>[]).map((item) => ({ ...item, description: `About ${item.title}` }));
      return Promise.resolve({ items, opened: items.length, found: items.length });
    },
  },
  {
    type: "browser.fillAndSubmit",
    execute: (input: Record<string, unknown>) =>
      Promise.resolve({ submitted: true, url: String(input.url), confirmation: JSON.stringify({ fields: input.fields, files: input.files }) }),
  },
  {
    type: "browser.submit",
    execute: (input: Record<string, unknown>) =>
      Promise.resolve({ submitted: true, url: String(input.url), confirmation: JSON.stringify({ actions: input.actions, files: input.files }) }),
  },
  // The query "unreachable" fails, for what a failed run shows; one starting "once" fails the first time only (M73-T5:
  // Retry).
  {
    type: "test.search",
    execute: (input: Record<string, unknown>) => {
      const query = String(input.query);
      if (query === "unreachable") return Promise.reject(new Error("The job board answered 503"));
      if (query.startsWith("once") && !askedOnce.has(query)) {
        askedOnce.add(query);
        return Promise.reject(new Error("The job board answered 503, this once"));
      }
      return Promise.resolve({ items: RECRUITERS.map((r) => ({ ...r, query })) });
    },
  },
  {
    type: "test.send",
    execute: (input: Record<string, unknown>) => Promise.resolve({ sentTo: String(input.to), sentBody: String(input.body) }),
  },
  {
    type: "test.wait",
    execute: async (input: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, Number(input.ms)));
      return { waited: Number(input.ms) };
    },
  },
  // M73-T5: the gated steps that would reach a real API, calendar or site: they answer with what they were asked to do.
  {
    type: "http.request",
    execute: (input: Record<string, unknown>) =>
      Promise.resolve({ status: 201, json: { method: input.method, url: input.url, received: input.body ?? null }, text: "" }),
  },
  {
    type: "calendar.create",
    execute: (input: Record<string, unknown>) =>
      Promise.resolve({
        created: true,
        eventId: "made-up-event",
        link: `https://calendar.example/event?title=${encodeURIComponent(String(input.title))}&start=${String(input.start)}`,
        meetLink: null,
        invited: (input.attendees as string[] | undefined) ?? [],
      }),
  },
  {
    type: "browser.upload",
    execute: (input: Record<string, unknown>) =>
      Promise.resolve({ uploaded: true, url: String(input.url), confirmation: JSON.stringify({ field: input.field, file: (input.file as { filename?: string }).filename }) }),
  },
  // M73-T5: teach mode without a browser or an LLM: it asks the user to show the list, then to check the two items it
  // "read", and Continue saves TAUGHT as the recipe's next version, as the real step does.
  {
    type: "browser.teach",
    execute: async (input: Record<string, unknown>, context: { userId: string; runId: string; dryRun?: boolean; attention: HeadedAttention }) => {
      const name = String(input.recipe);
      const url = String(input.url);
      await context.attention.needMe(`Teach ${name}: show the list to read (search, filters, cookie banner), then press Continue`, url);
      const db = createPrismaConnection();
      try {
        const owner = { userId: context.userId };
        const existing = await recipeResources.byAcronym(db.client, owner, name);
        const latest = existing ? await recipeResources.versions.latest(db.client, owner, existing.recipeId) : null;
        const version = (latest?.version ?? 0) + 1;
        await context.attention.needMe(`${name}: 2 items read on this page (outlined), the first ${TAUGHT_FIRST}. Continue saves it as v${version}; Abort discards it`, url);
        if (context.dryRun) return { recipe: name, version: null, url, items: [] };
        const target = existing ?? (await recipeResources.create(db.client, owner, { title: typeof input.title === "string" ? input.title : name, site: new URL(url).hostname }, name));
        await recipeResources.versions.create(db.client, owner, target.recipeId, { version, steps: TAUGHT, lastVerifiedAt: new Date(), taughtInRunId: context.runId });
        return { recipe: name, version, url, items: [{ url: TAUGHT_FIRST, title: "dotnet developer 1" }] };
      } finally {
        await db.close();
      }
    },
  },
  // M73-T5: asks for the user first when told to (`needs`), then stops at a safe point every 250 ms for `seconds`,
  // or until the user took over and handed the page back (a checkpoint that waited).
  {
    type: "test.headed",
    execute: async (input: Record<string, unknown>, context: { attention: HeadedAttention }) => {
      if (typeof input.needs === "string") {
        await context.attention.needMe(input.needs, CHECKOUT);
        return { handedBack: true };
      }
      const until = Date.now() + Number(input.seconds) * 1000;
      while (Date.now() < until) {
        const at = Date.now();
        await context.attention.checkpoint(CHECKOUT);
        if (Date.now() - at > 300) return { handedBack: true };
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return { handedBack: false };
    },
  },
];

/** The recipe the teach stand-in saves: a job board's search, on the made-up site it was taught on. */
export const TAUGHT = {
  url: "https://jobs.example.org/search?q={query}",
  params: { query: { description: "what to search for" } },
  item: "article.job",
  key: "url",
  fields: { url: { selector: "a", attr: "href", required: true }, title: { selector: "h2", required: true } },
};
const TAUGHT_FIRST = "https://jobs.example.org/jobs/dotnet-1";

/** The page test.headed works on: made up, never opened. */
export const CHECKOUT = "https://shop.example/checkout";

/** What a headed step gets to pause for the user (the worker's Attention). */
interface HeadedAttention {
  checkpoint(url?: string): Promise<void>;
  needMe(reason: string, url?: string): Promise<void>;
}

const askedOnce = new Set<string>();

function check(address: string, extra: Record<string, unknown> = {}) {
  const up = !address.includes("down");
  return { state: up ? "up" : "down", up, ms: up ? 42 : null, error: up ? null : "status 503", refused: false, checkedAt: new Date().toISOString(), address: "203.0.113.7", ...extra };
}
