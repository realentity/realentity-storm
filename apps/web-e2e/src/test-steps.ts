import { createPrismaConnection, recipes as recipeResources } from "@realentity/storm-db";
import { ReadFailure } from "@realentity/storm-shared";
import { type StepDefinition } from "@realentity/storm-steps";
import { z } from "zod";
import { testDay } from "@realentity/storm-testing";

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

/** M83-T3: how many times each of Page watch's pages has been read. */
const watched = new Map<string, number>();

/** M84-T7: how many times each pipeline has read DigitalOcean's balance. */
const balanceReads = new Map<string, number>();

/** M84-T6: how many times each pipeline has read its Sentry project's issues. */
const sentryReads = new Map<string, number>();

/** M84-T3: how many times each pipeline has read each registry address. */
const looked = new Map<string, number>();

/**
 * M84-T3: what the registries say of the reserved names, each read in turn: example.com registered (yours, 25 days to
 * its expiry); example.net in redemption, then pending delete; example.org pending delete, then free (404, read as an
 * answer); any other name free. Null: not a registry's address.
 */
function DOMAINS(url: URL, pipelineId: string): Record<string, unknown> | null {
  if (!["rdap.verisign.com", "rdap.publicinterestregistry.org"].includes(url.hostname)) return null;
  const name = url.pathname.split("/").pop() ?? "";
  const n = (looked.get(`${pipelineId} ${name}`) ?? 0) + 1;
  looked.set(`${pipelineId} ${name}`, n);
  const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const found = (status: string[], expires: number, changed: number) => ({
    items: [],
    text: "",
    documents: [{ url: url.href, status: 200, notModified: false, contentType: "application/rdap+json", title: null, truncated: false }],
    json: {
      ldhName: name.toUpperCase(),
      status,
      events: [
        { eventAction: "registration", eventDate: at(-3000) },
        { eventAction: "expiration", eventDate: at(expires) },
        { eventAction: "last changed", eventDate: at(changed) },
      ],
      entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "Example Registrar"]]] }],
    },
  });
  const free = { items: [], json: null, text: "", documents: [{ url: url.href, status: 404, notModified: false, contentType: "application/rdap+json", title: null, truncated: false }] };
  if (name === "example.com") return found(["client transfer prohibited"], 25, -30);
  if (name === "example.net") return n === 1 ? found(["redemption period"], -40, -10) : found(["pending delete"], -45, -1);
  if (name === "example.org") return n === 1 ? found(["pending delete"], -50, -2) : free;
  return free;
}

/** M83-T2: what Mentions' sources give for Acme Storm; null: not one of them. */
function MENTIONS(url: URL, query: string): Record<string, unknown>[] | null {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const rss = (id: string, title: string, summary: string, hours: number) => ({ id, title, url: id, published: ago(hours), summary, source: url.origin });
  const ours = query.includes("Acme Storm");
  if (url.hostname === "news.google.com")
    return ours
      ? [
          rss("https://press.example/acme-storm-2", "Acme Storm 2.0 released", "The workflow tool's new version, neutral. score 85", 2),
          rss("https://press.example/storm-weather", "Acme Storm weather warning", "Heavy rain expected. score 90", 3),
          rss("https://press.example/old", "Acme Storm last week", "An old one, neutral. score 70", 5 * 24),
        ]
      : [];
  if (url.hostname === "www.reddit.com")
    return ours ? [rss("https://forum.example/r/acme/1", "Acme Storm keeps crashing", "A negative post: it crashes on start. score 40", 1)] : [];
  if (url.hostname === "hn.algolia.com")
    return ours
      ? [{ objectID: "42", title: null, url: null, story_title: "Show HN: my tools", comment_text: "<p>I use Acme Storm daily, neutral.</p> score 30", author: "dev1", created_at: ago(4) }]
      : [];
  if (url.hostname === "api.github.com" && url.pathname === "/search/issues")
    return ours
      ? [{ html_url: "https://code.example/acme/storm/issues/7", title: "Support for Acme Storm", body: "Please add it, neutral. score 20", user: { login: "octo" }, created_at: ago(5) }]
      : [];
  if (url.hostname === "mastodon.social")
    return url.pathname === "/tags/acmestorm.rss" ? [rss("https://social.example/@grill/1", "Acme Storm Bar & Grill opens", "A namesake: a restaurant. score 10", 6)] : [];
  return null;
}

/** A made-up curve25519 public key (any 32 bytes are one) and its id, as GitHub's secrets/public-key answers. */
export const GITHUB_PUBLIC_KEY = { key_id: "e2e-key-1", key: Buffer.alloc(32, 7).toString("base64") };

/** db.query's calls so far, by pipeline. */
const queried = new Map<string, number>();

/** M73-T6: the calls of Tenders' portal (its recipe tenders_search) and of its grants feed. */
const TENDERS = [
  { url: "https://tenders.example/calls/101", title: "City website rebuild", buyer: "City of Plovdiv", deadline: "2027-02-15", budget: "120000", summary: "A public website in three languages. score 86" },
  { url: "https://tenders.example/calls/102", title: "Road salt supply", buyer: "Roads agency", deadline: "2027-01-20", budget: "40000", summary: "Salt for the winter. score 12" },
];
const GRANTS = [{ url: "https://grants.example/calls/7", title: "Open data grant", buyer: "Digital fund", deadline: "2027-03-01", budget: "60000", summary: "Tools that open public data. score 71" }];
/** M73-T6: a job board's postings (Job Search's recipe jobs_search): two employers', an agency's. */
const JOBS = [
  { url: "https://jobs.example.com/p/1", title: "Senior Node.js engineer", company: "Nova Apps", location: "Remote", posted: "2 days ago", description: "A product company: TypeScript and Node.js, remote. score 88" },
  { url: "https://jobs.example.com/p/2", title: "Full-stack developer", company: "Bright Labs", location: "Sofia, hybrid", posted: "3 days ago", description: "React and Node.js, two days in the office. score 64" },
  { url: "https://jobs.example.com/p/3", title: "Backend developer", company: "Hire Partners", location: "Remote", posted: "today", description: "A recruitment agency hiring for a client it doesn't name." },
].map((job) => ({ ...job, source: "jobs_search" }));

/** M73-T6: a listing site's flats to rent (Apartments' recipe listings_rent), the first cheaper from its second read. */
const listings = (read: number) =>
  [
    { url: "https://listings.example/rent/1", title: "Two rooms by the park", price: read === 1 ? "1 200 €" : "1 100 €", area: "Center", rooms: "2 rooms", size: "65 m²", floor: "3", agency: "City Homes", description: "A balcony, near the metro: a match." },
    { url: "https://listings.example/rent/2", title: "Studio on Main Street", price: "800 €", area: "Center", rooms: "1 room", size: "38 m²", floor: "1", agency: "City Homes", description: "Small, the balcony maybe shared." },
    { url: "https://listings.example/rent/3", title: "Loft by the river", price: "950 €", area: "Riverside", rooms: "2 rooms", size: "70 m²", floor: "5", agency: "Loft Living", description: "No pets allowed." },
  ].map((flat) => ({ ...flat, source: "listings_rent" }));

/**
 * The worker side: implementations of TEST_STEPS (the shape of the worker's StepExecutor), and stand-ins for catalog
 * steps that would reach a real site: browser.fillAndSubmit and browser.submit answer with what they were asked to send,
 * http.fetch with two made-up releases.
 */
export const TEST_EXECUTORS = [
  // M40-E1: the starter example reads public release feeds; here, two releases of the first feed, whatever it asks.
  {
    type: "http.fetch",
    execute: async (input: Record<string, unknown>, context?: { pipelineId?: string; requested?: (report: Record<string, unknown>) => Promise<void> }) => {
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
      // M73-T6: a feed address mistyped isn't there.
      if (url.pathname.includes("typo")) {
        await report(404, "answer");
        throw new ReadFailure("answer", `${source}: 404 Not Found`);
      }
      await report(200, null);
      if (url.hostname === "grants.example") return { items: GRANTS.map((g) => ({ ...g, source: "feed" })), json: null, text: "", documents: [] };
      // M83-T1: Feeds' news feed: twelve articles of the last hours, each scored by what its summary says (95 down to
      // 40), and one of five days ago, too old to be read.
      if (url.hostname === "news.example") {
        const article = (n: number, hoursAgo: number, score: number) => ({
          id: `https://news.example/articles/${n}`,
          title: `Article ${n}`,
          url: `https://news.example/articles/${n}`,
          published: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
          summary: `What article ${n} says. score ${score}`,
          source: "https://news.example",
        });
        const items = [...Array.from({ length: 12 }, (_, i) => article(i + 1, i + 1, 95 - i * 5)), article(13, 5 * 24, 99)];
        return { items, json: null, text: "", documents: [] };
      }
      // M83-T2: Mentions' sources, for the term Acme Storm (what each says decides the scripted model's answers: a label
      // it names, "score NN"): an important release, one ruled out by its Not-with word (weather), one too old, a
      // complaint, a comment, an issue, and a namesake on Mastodon.
      const asked = (input.query ?? {}) as Record<string, unknown>;
      // M84-T3: the registries (RDAP) for Domains, each name answering in turn (DOMAINS below).
      const registered = DOMAINS(url, context?.pipelineId ?? "");
      if (registered) return registered;
      const searched = typeof asked.q === "string" ? asked.q : typeof asked.query === "string" ? asked.query : "";
      const mentioned = MENTIONS(url, searched);
      if (mentioned) return { items: mentioned, json: null, text: "", documents: [] };
      // M84-T4: GitHub's advisories for acme-parser@1.2.0: one that reaches its use (score 85), one that doesn't (30);
      // any other package none.
      if (url.hostname === "api.github.com" && url.pathname === "/advisories") {
        const affects = typeof asked.affects === "string" ? asked.affects : "";
        const advisory = (id: string, summary: string, severity: string, range: string, fixed: string) => ({
          ghsa_id: id,
          cve_id: `CVE-2026-${id.slice(-4)}`,
          summary,
          severity,
          html_url: `https://advisories.example/${id}`,
          published_at: new Date(Date.now() - 86_400_000).toISOString(),
          vulnerabilities: [{ package: { ecosystem: "npm", name: "acme-parser" }, vulnerable_version_range: range, first_patched_version: fixed }],
        });
        const items =
          affects === "acme-parser@1.2.0"
            ? [
                advisory("GHSA-e2e1-0001", "Code injection in acme-parser's templates. score 85", "high", "< 1.3.0", "1.3.0"),
                advisory("GHSA-e2e1-0002", "A slow regular expression in acme-parser's CLI. score 30", "medium", "< 1.2.5", "1.2.5"),
              ]
            : [];
        return { items, json: items, text: "", documents: [] };
      }
      // M84-T7: DigitalOcean's balance: 40 spent this month at the first read, 48 after.
      if (url.hostname === "api.digitalocean.com" && url.pathname === "/v2/customers/my/balance") {
        const n = (balanceReads.get(context?.pipelineId ?? "") ?? 0) + 1;
        balanceReads.set(context?.pipelineId ?? "", n);
        const json = { month_to_date_balance: "0.00", account_balance: "0.00", month_to_date_usage: n === 1 ? "40.00" : "48.00", generated_at: new Date().toISOString() };
        return { items: [], json, text: "", documents: [] };
      }
      // M84-T6: a Sentry project's unresolved issues, each read in turn: TypeError's events 5, 6, 7 then 30 (growing
      // far faster than usual), and a second issue from the second read on (new).
      if (url.hostname === "sentry.io" && url.pathname === "/api/0/projects/acme/shop/issues/") {
        const n = (sentryReads.get(context?.pipelineId ?? "") ?? 0) + 1;
        sentryReads.set(context?.pipelineId ?? "", n);
        const issue = (id: string, title: string, count: number) => ({
          id, title, culprit: "cart/checkout", level: "error", count: String(count), userCount: 2,
          firstSeen: new Date(Date.now() - 86_400_000).toISOString(), lastSeen: new Date().toISOString(),
          permalink: `https://errors.example/acme/shop/issues/${id}/`,
        });
        const items = [issue("101", "TypeError: cart is undefined", [5, 6, 7, 30][Math.min(n, 4) - 1]), ...(n >= 2 ? [issue("102", "RangeError: quantity out of range", 1)] : [])];
        return { items, json: items, text: "", documents: [] };
      }
      // M84-T5: a failed workflow run's jobs (one failed in its tests, one fine) and the failed job's annotations.
      if (url.hostname === "api.github.com" && /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
        const jobs = [
          { id: 901, name: "test", conclusion: "failure", html_url: "https://code.example/acme/shop/actions/runs/77/job/901", steps: [{ name: "Install", conclusion: "success" }, { name: "Run the tests", conclusion: "failure" }] },
          { id: 902, name: "lint", conclusion: "success", html_url: "https://code.example/acme/shop/actions/runs/77/job/902", steps: [] },
        ];
        return { items: jobs, json: { total_count: 2, jobs }, text: "", documents: [] };
      }
      if (url.hostname === "api.github.com" && /\/check-runs\/901\/annotations$/.test(url.pathname)) {
        const notes = [{ path: "src/cart.test.ts", start_line: 42, annotation_level: "failure", message: "Expected 3 items, received 2" }];
        return { items: notes, json: notes, text: "", documents: [] };
      }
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
        // M73-T6: published in the last hours, as a feed read now has them (Announcements reads the last 3 days').
        published: new Date(Date.now() - n * 3_600_000).toISOString(),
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
  // M73-T6: a shop's product page (Prices), by its address: "structured" has its product data (JSON-LD), "text-only"
  // only its text, a page with "gone" in it can't be read.
  {
    type: "page.data",
    execute: (input: Record<string, unknown>) => {
      const url = String(input.url);
      const page = { url, title: "A shop", data: [] as Record<string, unknown>[], meta: {}, text: "", source: "page" as "page" | null, problem: null as string | null };
      // M83-T3: Page watch's pages, each read in turn: a shop whose price drops under 300 (its condition comes true), a
      // job list that grows by one (a small change), a daily page read once.
      if (url.startsWith("https://watch.example/")) {
        const n = (watched.get(url) ?? 0) + 1;
        watched.set(url, n);
        const texts: Record<string, string[]> = {
          "https://watch.example/shop": ["now: Price 320 EUR, in stock\nmet: no", "now: Price 280 EUR, in stock\nmet: yes"],
          "https://watch.example/jobs": ["now: Backend developer\nmet:", "now: Backend developer and Office manager score 30\nmet:"],
          "https://watch.example/daily": ["now: Open\nmet:"],
        };
        const list = texts[url] ?? ["now: nothing\nmet:"];
        page.text = list[Math.min(n, list.length) - 1];
        return Promise.resolve({ items: [page], problems: [] });
      }
      if (url.includes("structured")) {
        page.data = [{ type: ["Product"], name: "Winter jacket", offers: { price: 89.9, priceCurrency: "EUR", availability: "https://schema.org/InStock" } }];
      } else if (url.includes("text-only")) {
        page.text = "title: Winter jacket\nprice: 74.50\ncurrency: EUR\nin_stock: yes";
      } else if (url.includes("gone")) {
        Object.assign(page, { source: null, problem: "the page answered 404" });
      }
      return Promise.resolve({ items: [page], problems: page.problem ? [`${url}: ${page.problem}`] : [] });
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
    // M84-T3: a site with "soon" in its address has a certificate 6 days from its end.
    execute: (input: Record<string, unknown>) =>
      Promise.resolve(
        check(String(input.url), {
          status: String(input.url).includes("down") ? 503 : 200,
          certExpires: String(input.url).includes("soon") ? "2027-01-08" : "2027-01-31",
          certDays: String(input.url).includes("soon") ? 6 : 78,
          matched: null,
        }),
      ),
  },
  {
    type: "net.check",
    execute: (input: Record<string, unknown>) => Promise.resolve(check(String(input.host))),
  },
  // A recipe's Try: two postings for any search, and the redesigned page for the query "redesigned" (reading a real
  // list is the worker's tests', against a local job board).
  {
    type: "browser.extract",
    execute: (input: Record<string, unknown>, context: { pipelineId: string }) => {
      const recipe = String((input.recipes as string[])[0]);
      if (recipe === "tenders_search") return Promise.resolve({ items: TENDERS.map((t) => ({ ...t, source: "portal" })), pages: 1 });
      if (recipe === "jobs_search") return Promise.resolve({ items: JOBS, pages: 1 });
      if (recipe === "listings_rent") {
        const n = (queried.get(context.pipelineId) ?? 0) + 1;
        queried.set(context.pipelineId, n);
        return Promise.resolve({ items: listings(n), pages: 1 });
      }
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
  // M73-T6: a call's application form (Tenders), filled from the profile and the call.
  {
    type: "browser.mapForm",
    execute: (input: Record<string, unknown>) => {
      const about = input.about as { call?: unknown; us?: string };
      const call = (Array.isArray(about.call) ? about.call[0] : about.call) as { title?: string } | undefined;
      const company = /^We are ([^:]+):/.exec(about.us ?? "")?.[1] ?? "";
      return Promise.resolve({
        formUrl: `${String(input.url)}/apply`,
        fields: [
          { key: "#company", label: "Company", type: "text", required: true, value: company, source: "profile" },
          { key: "#why", label: "Why you", type: "textarea", required: true, value: `We fit "${call?.title ?? "this call"}": ${about.us?.split("\n")[0] ?? ""}`, source: "written" },
        ],
        files: [],
        submit: "Submit application",
        notes: "",
      });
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
    execute: (input: Record<string, unknown>) => {
      const url = String(input.url);
      const echo = { method: input.method, url, received: input.body ?? null };
      // M73-T6: a post's address, as Mastodon and Bluesky answer a new one.
      const posted = url.endsWith("/api/v1/statuses")
        ? { id: "1", url: `${new URL(url).origin}/@me/1` }
        : url.endsWith("/com.atproto.repo.createRecord")
          ? { uri: "at://did:plc:e2e/app.bsky.feed.post/3kmadeup" }
          : {};
      return Promise.resolve({ status: 201, json: { ...echo, ...posted }, text: "" });
    },
  },
  // M73-T6: a login that answers with a token (Bluesky's createSession), only what `keep` names.
  {
    type: "http.session",
    execute: (input: Record<string, unknown>) =>
      Promise.resolve(Object.fromEntries(((input.keep as string[] | undefined) ?? []).map((key) => [key, `made-up-${key}`]))),
  },
  // M73-T6: the calendar has one meeting tomorrow at 10:00 (the browser stack has no Google).
  {
    type: "calendar.find",
    execute: () => {
      const day = testDay(1);
      const event = { id: "made-up-busy", title: "Team meeting", start: `${day}T10:00:00`, end: `${day}T11:00:00`, allDay: false, location: null };
      return Promise.resolve({ events: [{ ...event, link: null, meetLink: null, attendees: [], organizer: null }], count: 1, none: false });
    },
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
