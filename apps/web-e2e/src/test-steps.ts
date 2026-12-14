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
];

/**
 * The worker side: implementations of TEST_STEPS (the shape of the worker's StepExecutor), and stand-ins for catalog
 * steps that would reach a real site: browser.fillAndSubmit and browser.submit answer with what they were asked to send,
 * http.fetch with two made-up releases.
 */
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
  {
    type: "test.search",
    // The query "unreachable" fails, for what a failed run shows.
    execute: (input: Record<string, unknown>) =>
      input.query === "unreachable"
        ? Promise.reject(new Error("The job board answered 503"))
        : Promise.resolve({ items: RECRUITERS.map((r) => ({ ...r, query: String(input.query) })) }),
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
];

function check(address: string, extra: Record<string, unknown> = {}) {
  const up = !address.includes("down");
  return { state: up ? "up" : "down", up, ms: up ? 42 : null, error: up ? null : "status 503", refused: false, checkedAt: new Date().toISOString(), address: "203.0.113.7", ...extra };
}
