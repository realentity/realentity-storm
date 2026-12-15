import { defaultCatalog } from "@realentity/storm-steps";
import { createServer, type Server } from "node:http";
import { type AddressInfo, BlockList } from "node:net";
import { BrowserPool } from "../src/browser/browser-pool";
import { NO_ATTENTION, type OutsideRequestReport, type StepContext } from "../src/runner/step-executor";
import { type HttpFetchOptions } from "../src/steps/http-steps";
import { PageDataStep } from "../src/steps/page-data-step";

const event = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "WebPage", name: "Tickets", mainEntity: { "@type": "Event", name: "Spring concert", eventStatus: "https://schema.org/EventScheduled" } },
    { "@type": "Organization", name: "Hall" },
  ],
});

/** A site: pages with data, one that turns away anything but a browser, one whose data a script adds, one with text only. */
class Site {
  requests: { path: string; agent: string }[] = [];
  private server!: Server;
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const path = req.url ?? "/";
      const agent = req.headers["user-agent"] ?? "";
      this.requests.push({ path, agent });
      const html = (head: string, body = "") => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<html><head>${head}</head><body>${body}</body></html>`);
      const added = `<script>const s = document.createElement("script"); s.type = "application/ld+json"; s.text = ${JSON.stringify(event)}; document.head.append(s);</script>`;
      if (path === "/event") return html(`<title>Tickets</title><meta property="og:title" content="Spring concert"><script type="application/ld+json">${event}</script>`, "<h1>Spring concert</h1>");
      if (path === "/guarded") {
        if (!agent.includes("Chrome")) return res.writeHead(403).end("Forbidden");
        return html("<title>Tickets</title>", added);
      }
      // A plain answer with meta tags only; the data comes from a script.
      if (path === "/scripted") return html('<title>Tickets</title><meta property="og:title" content="Spring concert">', added);
      if (path === "/micro") return html("<title>Kettle</title>", '<div itemscope><span itemprop="name" content="Kettle"></span><span itemprop="price" content="49.99"></span></div>');
      if (path === "/text") return html("<title>Kettle</title>", "<h1>Steel kettle</h1><p>Now € 49,99. In stock.</p>");
      if (path === "/long") return html("<title>Long</title>", `<script type="application/ld+json">${event}</script><p>${"word ".repeat(5_000)}</p>`);
      if (path === "/check") return html("<title>Just a moment</title>", "<p>Verify you are human to continue.</p>");
      if (path === "/away") return res.writeHead(302, { location: `http://elsewhere.localhost:${this.port}/event` }).end();
      res.writeHead(404).end();
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
  }

  url(path: string, host = "site.localhost"): string {
    return `http://${host}:${this.port}${path}`;
  }

  stop(): Promise<void> {
    return new Promise((done) => this.server.close(() => done()));
  }
}

const DNS: Record<string, { address: string; family: number }[]> = {
  "site.localhost": [{ address: "127.0.0.1", family: 4 }],
  "elsewhere.localhost": [{ address: "127.0.0.1", family: 4 }],
  "inner.localhost": [{ address: "10.0.0.5", family: 4 }],
};
const resolve: HttpFetchOptions["resolve"] = (host) =>
  DNS[host] ? Promise.resolve(DNS[host]) : Promise.reject(new Error(`getaddrinfo ENOTFOUND ${host}`));

/** The private ranges, but with 127.0.0.1 reachable: the local site stands in for a public one. */
function exceptLoopback(): BlockList {
  const list = new BlockList();
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  return list;
}

type Page = { url: string; title: string | null; data: Record<string, unknown>[]; meta: Record<string, string>; text: string; source: string | null; problem: string | null };

// M78-T1: a page's machine-readable data, any type, the browser only when a page needs it.
describe("page.data: a page's machine-readable data", () => {
  let site: Site;
  let pool: BrowserPool;
  let step: PageDataStep;
  let requested: OutsideRequestReport[];

  beforeAll(async () => {
    site = new Site();
    await site.start();
    pool = new BrowserPool();
  });

  beforeEach(() => {
    site.requests = [];
    requested = [];
    step = new PageDataStep({ blocked: exceptLoopback(), resolve }, pool);
  });

  afterAll(async () => {
    await pool.close();
    await site.stop();
  });

  const context = (allowedDomains: string[], ownHost?: boolean): StepContext => ({
    runId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000003",
    pipelineId: "00000000-0000-4000-8000-000000000002",
    stepId: "s",
    stepKey: "k",
    itemIndex: null,
    dryRun: false,
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    allowedDomains,
    ...(ownHost ? { ownHost } : {}),
    requested: (report) => (requested.push(report), Promise.resolve()),
  });
  const read = (raw: Record<string, unknown>, allowed = ["site.localhost"], ownHost?: boolean) =>
    step.execute(defaultCatalog().get("page.data")!.input.parse(raw), context(allowed, ownHost)) as Promise<{ items: Page[]; problems: string[] }>;
  const agents = (path: string) => site.requests.filter((r) => r.path === path).map((r) => (r.agent.includes("Chrome") ? "browser" : "plain"));

  it("a page's JSON-LD of any type, its meta and its text, without a browser; the request in the outside requests' log", async () => {
    const { items, problems } = await read({ url: site.url("/event") });
    expect(items).toEqual([
      {
        url: site.url("/event"),
        title: "Tickets",
        data: [
          { type: "WebPage", name: "Tickets", mainEntity: { type: "Event", name: "Spring concert", eventStatus: "EventScheduled" } },
          { type: "Event", name: "Spring concert", eventStatus: "EventScheduled" },
          { type: "Organization", name: "Hall" },
        ],
        meta: { "og:title": "Spring concert" },
        text: "Tickets Spring concert",
        source: "page",
        problem: null,
      },
    ]);
    expect(problems).toEqual([]);
    expect(agents("/event")).toEqual(["plain"]);
    expect(requested).toEqual([expect.objectContaining({ connection: site.url("").replace(/\/$/, ""), method: "GET", path: "/event", status: 200, failureKind: null })]);
    // A long page's text is cut, for the model that may read it.
    expect((await read({ url: site.url("/long") })).items[0].text).toHaveLength(12_000);
    // Microdata is data too: no browser for it.
    expect((await read({ url: site.url("/micro") })).items[0]).toMatchObject({ meta: { name: "Kettle", price: "49.99" }, source: "page", problem: null });
    expect(agents("/micro")).toEqual(["plain"]);
  });

  it("the browser when a page refuses a plain request, or holds no data until its scripts run; never with browser: never", async () => {
    expect((await read({ url: site.url("/guarded") })).items[0]).toMatchObject({ data: [expect.objectContaining({ type: "WebPage" }), expect.anything(), expect.anything()], source: "browser", problem: null });
    expect(agents("/guarded")).toEqual(["plain", "browser"]);
    // Meta tags alone aren't data: the browser runs the script that adds it.
    expect((await read({ url: site.url("/scripted") })).items[0]).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ type: "Event" })]) as unknown, source: "browser" });
    expect(agents("/scripted")).toEqual(["plain", "browser"]);

    await expect(read({ url: site.url("/guarded"), browser: "never" })).rejects.toThrow("No page read: " + site.url("/guarded") + ": the site answered 403 (browser: never)");
    // Read, but without data: its meta and text still come, and the problem says it.
    expect((await read({ url: site.url("/scripted"), browser: "never" })).items[0]).toEqual(
      expect.objectContaining({ data: [], meta: { "og:title": "Spring concert" }, source: "page", problem: "the page has no data (browser: never)" }),
    );
    site.requests = [];
    expect((await read({ url: site.url("/event"), browser: "always" })).items[0]).toMatchObject({ source: "browser", problem: null });
    expect(agents("/event")).toEqual(["browser"]);
  });

  it("with types: a page holding only others opens in the browser; a page with no data at all gives its text from there", async () => {
    expect((await read({ url: site.url("/event"), types: ["Product"] })).items[0]).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ type: "Event" })]) as unknown,
      source: "browser",
      problem: "the page has no data, also in the browser",
    });
    expect((await read({ url: site.url("/event"), types: ["Event"] })).items[0]).toMatchObject({ source: "page", problem: null });
    const { items } = await read({ url: site.url("/text") });
    expect(items[0]).toEqual(expect.objectContaining({ title: "Kettle", data: [], text: "Steel kettle Now € 49,99. In stock.", source: "browser" }));
  });

  it("one page's problem is that page's (gone, a check page); fails only when none was read, unless failWhenNone is false", async () => {
    const { items, problems } = await read({ urls: [site.url("/gone"), site.url("/check"), site.url("/event")] });
    expect(items.map((i) => [i.source, i.problem])).toEqual([
      [null, "the page is gone (404)"],
      [null, "the page has no data; in the browser, the site shows a check: CAPTCHA"],
      ["page", null],
    ]);
    expect(problems).toEqual([`${site.url("/gone")}: the page is gone (404)`, `${site.url("/check")}: the page has no data; in the browser, the site shows a check: CAPTCHA`]);
    await expect(read({ url: site.url("/gone") })).rejects.toMatchObject({ name: "ReadFailure", kind: "answer", message: `No page read: ${site.url("/gone")}: the page is gone (404)` });
    expect((await read({ url: site.url("/gone"), failWhenNone: false })).items).toEqual([
      { url: site.url("/gone"), title: null, data: [], meta: {}, text: "", source: null, problem: "the page is gone (404)" },
    ]);
    await expect(read({})).rejects.toThrow("page.data reads `url` or `urls`: give one of them");
  });

  it("reads only allowed hosts (a field of mine on its own), never private addresses, no redirect elsewhere, in the browser neither", async () => {
    await expect(read({ url: site.url("/event") }, ["other.test"])).rejects.toThrow("Refused: site.localhost isn't in the pipeline's allowedDomains");
    // A url of mine (the compiler's ownHost) is read on its own host, though allowedDomains doesn't name it.
    expect((await read({ url: site.url("/event") }, [], true)).items[0]).toMatchObject({ source: "page", problem: null });
    await expect(read({ url: site.url("/event", "inner.localhost") }, ["inner.localhost"])).rejects.toThrow("Refused: inner.localhost resolves to a private or local address (10.0.0.5)");
    await expect(read({ url: site.url("/event", "inner.localhost"), browser: "always" }, ["inner.localhost"])).rejects.toThrow(
      "Refused: inner.localhost resolves to a private or local address (10.0.0.5)",
    );
    await expect(read({ url: site.url("/away") })).rejects.toThrow("Refused: elsewhere.localhost isn't in the pipeline's allowedDomains");
    await expect(read({ url: site.url("/away"), browser: "always" })).rejects.toThrow("Refused: elsewhere.localhost isn't in the pipeline's allowedDomains");
    // A refusal is the step's failure, not a page's problem: not with failWhenNone false, nor without the browser.
    await expect(read({ url: site.url("/away"), browser: "never", failWhenNone: false })).rejects.toMatchObject({
      message: "Refused: elsewhere.localhost isn't in the pipeline's allowedDomains",
    });
    expect(site.requests.filter((r) => r.path === "/event" && r.agent.includes("Chrome"))).toHaveLength(0);
  });
});
