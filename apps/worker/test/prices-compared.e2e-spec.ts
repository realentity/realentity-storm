import { exampleYaml } from "@realentity/storm-shared/example-files";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { emptyUsage, ModelRouter, type LlmClient, type StructuredRequest } from "@realentity/storm-llm";
import { acronymFromTitle, readAppSource } from "@realentity/storm-shared";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { createServer, type Server } from "node:http";
import { type AddressInfo, BlockList } from "node:net";
import { type z } from "zod";
import { BrowserPool } from "../src/browser/browser-pool";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { FilterStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { HistoryStep } from "../src/steps/history-step";
import { type HttpFetchOptions } from "../src/steps/http-steps";
import { ExtractStep } from "../src/steps/llm-steps";
import { AlertStep, MapStep } from "../src/steps/map-alert-steps";
import { PageDataStep } from "../src/steps/page-data-step";
import { ProductStep } from "../src/steps/product-step";
import { Counting, createVersion } from "./support/test-steps";
import { keepTypes, readItems, saveRow } from "./support/type-ids";

jest.setTimeout(120_000);

const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const offer = (price: unknown, stock = "InStock", currency = "EUR") => ({ "@type": "Offer", price, priceCurrency: currency, availability: `https://schema.org/${stock}` });
const group = {
  "@context": "https://schema.org/",
  "@type": "ProductGroup",
  name: "Padded Jacket",
  hasVariant: ["M", "L"].flatMap((size) => ["Black", "Green"].map((color) => ({ "@type": "Product", color, size, offers: offer(color === "Black" && size === "M" ? 343.16 : 400) }))),
};

/**
 * M78-T2: shop pages made up for the test (none copied from a shop), each a shape real shops use: a ProductGroup's
 * variants, Products in @graph with additionalProperty (in German), an AggregateOffer, a priceSpecification in another
 * notation, variants only in their names, meta tags only, microdata only, sold out, a bot wall whose page a script
 * fills, other data with the product added by a script, text only, gone.
 */
const PAGES: Record<string, (agent: string) => { status: number; body: string }> = {
  "/group": () => page("<title>Padded Jacket | Shop</title>" + ld(group)),
  "/graph": () =>
    page(
      ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "BreadcrumbList", itemListElement: [] },
          ...[
            ["Green", "L", "129,95"],
            ["Black", "L", "119,95"],
          ].map(([farbe, größe, price]) => ({
            "@type": "Product",
            name: "Regenjacke",
            sku: `R-${farbe}-${größe}`,
            additionalProperty: [
              { "@type": "PropertyValue", name: "Farbe", value: farbe },
              { "@type": "PropertyValue", name: "Größe", value: größe },
            ],
            offers: offer(price),
          })),
        ],
      }),
    ),
  "/aggregate": () =>
    page(ld({ "@type": "Product", name: "Kettle", offers: { "@type": "AggregateOffer", offers: [offer(59, "OutOfStock"), offer(70), offer(64.5)] } })),
  "/spec": () =>
    page(ld({ "@type": "Product", name: "Sofa", offers: { "@type": "Offer", availability: "InStock", priceSpecification: { "@type": "UnitPriceSpecification", price: "1.299,00", priceCurrency: "BGN" } } })),
  "/named": () => page(ld([{ "@type": "Product", name: "Jacket - Black | M", offers: offer(210) }, { "@type": "Product", name: "Jacket - Green | M", offers: offer(205) }])),
  "/meta": () =>
    page('<title>Kettle - Shop</title><meta property="og:title" content="Steel Kettle"><meta property="product:price:amount" content="49.90">' +
      '<meta property="product:price:currency" content="EUR"><meta property="product:availability" content="instock">'),
  "/itemprop": () =>
    page("<title>Lamp</title>", '<div itemscope><span itemprop="price" content="19.99"></span><span itemprop="priceCurrency" content="EUR"></span><link itemprop="availability" href="https://schema.org/OutOfStock"></div>'),
  "/soldout": () => page(ld({ "@type": "Product", name: "Tent", offers: [offer(30, "OutOfStock"), offer(25, "OutOfStock")] })),
  "/guarded": (agent) =>
    agent.includes("Chrome")
      ? page("<title>Jacket</title>", `<script>const s = document.createElement("script"); s.type = "application/ld+json"; s.text = ${JSON.stringify(JSON.stringify(group))}; document.head.append(s);</script>`)
      : { status: 403, body: "Forbidden" },
  // Other data plain (a breadcrumb trail); the product added by a script: the browser for it.
  "/breadcrumbs": () =>
    page(
      ld({ "@type": "BreadcrumbList", itemListElement: [] }),
      `<script>const s = document.createElement("script"); s.type = "application/ld+json"; s.text = ${JSON.stringify(JSON.stringify(group))}; document.head.append(s);</script>`,
    ),
  "/text": () => page("<title>Kettle</title>", "<h1>Steel kettle</h1><p>Now € 49,99 (was € 59,99). In stock.</p>"),
};
function page(head: string, body = ""): { status: number; body: string } {
  return { status: 200, body: `<html><head>${head}</head><body>${body}</body></html>` };
}

/** Each Shop of the comparison: its page, the variant wanted (as the user types it), and what both must read. */
const SHOPS: { path: string; variant?: string }[] = [
  { path: "/group", variant: "size: M, color: Black" },
  { path: "/group", variant: "color: Green" },
  { path: "/group" },
  { path: "/group", variant: "size: XL" },
  { path: "/group", variant: "size: M, fit" },
  { path: "/graph", variant: "colour: green, size: L" },
  { path: "/aggregate" },
  { path: "/spec" },
  { path: "/named", variant: "color: Black, size: M" },
  { path: "/meta" },
  { path: "/meta", variant: "size: M" },
  { path: "/itemprop" },
  { path: "/soldout" },
  { path: "/guarded", variant: "size: M, color: Black" },
  { path: "/breadcrumbs" },
  { path: "/text" },
  { path: "/gone" },
];

/** The cheap model reading a page's text, for either step: shop.product's answer, or llm.extract's fields. */
class PageModel implements LlmClient {
  calls = 0;
  structured<S extends z.ZodObject>(request: StructuredRequest<S>) {
    this.calls++;
    const answer =
      "found" in request.schema.shape
        ? { found: true, title: "Steel kettle", price: 49.99, currency: "EUR", inStock: true, note: "the current price" }
        : { values: Object.entries({ title: "Steel kettle", price: "49.99", currency: "eur", in_stock: "yes" }).map(([name, value]) => ({ name, value })) };
    return Promise.resolve({ output: request.schema.parse(answer), usage: { ...emptyUsage(), calls: 1, costUsd: 0.001 } });
  }
}

const resolve: HttpFetchOptions["resolve"] = (host) =>
  host === "shop.localhost" ? Promise.resolve([{ address: "127.0.0.1", family: 4 }]) : Promise.reject(new Error(`getaddrinfo ENOTFOUND ${host}`));
const blocked = new BlockList();
blocked.addSubnet("10.0.0.0", 8, "ipv4");

// M78-T2: before shop.product goes, the Prices App on page.data reads every shop page as it did.
describe("Prices on page.data reads the shop pages as shop.product did", () => {
  let db: PrismaConnection;
  let userId: string;
  let server: Server;
  let base: string;
  let pool: BrowserPool;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    server = createServer((req, res) => {
      const answer = PAGES[req.url ?? ""]?.(req.headers["user-agent"] ?? "");
      if (!answer) return res.writeHead(404).end();
      res.writeHead(answer.status, { "content-type": "text/html; charset=utf-8" }).end(answer.body);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://shop.localhost:${(server.address() as AddressInfo).port}`;
    pool = new BrowserPool();
  });

  afterAll(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.collection.deleteMany();
    await pool.close();
    await new Promise((done) => server.close(done));
    await db.close();
  });

  /** shop.product's reading of each shop: what Prices kept of it (a title only with a price, as an Offer keeps it). */
  const before = async (): Promise<Record<string, unknown>[]> => {
    const step = new ProductStep(new PageModel(), new ModelRouter(() => Promise.resolve(null)), { blocked, resolve }, pool);
    const context: StepContext = {
      runId: "00000000-0000-4000-8000-000000000001",
      userId,
      pipelineId: "00000000-0000-4000-8000-000000000002",
      stepId: "s",
      stepKey: "k",
      itemIndex: null,
      dryRun: false,
      recordUsage: () => undefined,
      attention: NO_ATTENTION,
      allowedDomains: ["shop.localhost"],
    };
    const input = defaultCatalog().get("shop.product")!.input;
    const read: Record<string, unknown>[] = [];
    for (const shop of SHOPS) {
      const out = (await step.execute(input.parse({ url: base + shop.path, select: shop.variant ?? null, failWhenNone: false }), context)) as { items: Record<string, unknown>[] };
      const r = out.items[0];
      const priced = typeof r.price === "number";
      read.push({ price: r.price, currency: priced ? r.currency : null, in_stock: priced ? r.inStock : null, title: priced ? r.title : null, problem: r.problem !== null });
    }
    return read;
  };

  /** The Prices App's run over the same shops, on page.data: its Offers. */
  const after = async (model: PageModel): Promise<Record<string, unknown>[]> => {
    const source = exampleYaml("apps/prices.yaml");
    const created = await db.client.app.create({ data: { userId, name: "Prices", acronym: acronymFromTitle("Prices")! } });
    const version = await db.client.appVersion.create({ data: { appId: created.appId, version: 1, definition: {}, source } });
    await db.client.app.update({ where: { appId: created.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, created.appId);
    const appId = created.appId;
    for (const [i, shop] of SHOPS.entries()) {
      await saveRow(db.client, appId, "product", { key: `P${i}`, value: { name: `P${i}` }, mine: {} });
      await saveRow(db.client, appId, "shop", { key: `S${i}`, value: { name: `S${i}` }, mine: { product: `P${i}`, url: base + shop.path, ...(shop.variant ? { variant: shop.variant } : {}) } });
    }
    const runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([
        new ReadStep(db.client),
        new MapStep(),
        new PageDataStep({ blocked, resolve }, pool),
        new ExtractStep(model, new ModelRouter(() => Promise.resolve(null))),
        new SaveStep(db.client),
        new FilterStep(),
        new HistoryStep(db.client),
        new AlertStep(db.client),
        new Counting("notify.telegram", () => ({ sent: true })),
      ]),
    );
    const versionId = await createVersion(db.client, userId, exampleYaml("prices"), new PipelineCompiler(defaultCatalog()), { app: readAppSource(source) });
    const runId = await runner.start(versionId, { trigger: "manual" });
    const status = await runner.advance(runId);
    if (status !== "DONE") {
      const failed = await db.client.step.findMany({ where: { runId, error: { not: null } }, select: { stepKey: true, error: true } });
      throw new Error(`${status}: ${failed.map((f) => `${f.stepKey}: ${f.error}`).join("\n")}`);
    }
    const offers = await readItems(db.client, appId, "offer");
    return SHOPS.map((shop, i) => {
      const o = offers.find((row) => (row.value as { product: string }).product === `P${i}`)!.value;
      return { price: o.price ?? null, currency: o.currency ?? null, in_stock: o.in_stock ?? null, title: o.title ?? null, problem: typeof o.problem === "string" };
    });
  };

  it("the same price, currency, stock, title and problem for each shop; the model only for the page with text", async () => {
    const was = await before();
    const model = new PageModel();
    const now = await after(model);
    expect(now.map((row, i) => ({ shop: SHOPS[i], ...row }))).toEqual(was.map((row, i) => ({ shop: SHOPS[i], ...row })));
    expect(model.calls).toBe(1);
    // What the pages gave, so the comparison isn't of two empty readings.
    expect(was.map((r) => r.price)).toEqual([343.16, 400, 343.16, null, null, 129.95, 64.5, 1299, 210, 49.9, null, 19.99, 25, 343.16, 343.16, 49.99, null]);
    expect(was.map((r) => r.in_stock)).toEqual([true, true, true, null, null, true, true, true, true, true, null, false, false, true, true, true, null]);
  });
});
