import { ReadFailure } from "@realentity/storm-shared";
import { type BrowserPool } from "../browser/browser-pool";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { pageText, type HttpFetchOptions } from "./http-steps";
import { holdsData, pageDataOf } from "./page-data";
import { PageReader, type BrowserUse, type PageRead } from "./page-reader";

interface PageDataInput {
  url?: string;
  urls?: string[];
  types?: string[];
  browser: BrowserUse;
  timeoutSeconds: number;
  failWhenNone: boolean;
}

/** The page text an item keeps, for llm.extract when the page has no data. */
const MAX_TEXT = 12_000;

/**
 * page.data (M78-T1): a page's machine-readable data, any schema.org type: its JSON-LD nodes, its meta and itemprop
 * values, and its text. Read without a browser first; a page that refuses that, or holds no data (of `types`, when
 * given), opens in the headless browser (data added by scripts, bot walls that let a browser in). Only hosts on
 * allowedDomains (a field of mine on its own host too), never private addresses. One problem per page (gone, a check
 * page, no data) is that page's; the step fails only when no page could be read at all, unless failWhenNone is false.
 */
export class PageDataStep implements StepExecutor {
  readonly type = "page.data";
  private readonly pages: PageReader;

  constructor(options: HttpFetchOptions = {}, pool?: BrowserPool) {
    this.pages = new PageReader(options, pool);
  }

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { url, urls, types, browser, timeoutSeconds, failWhenNone } = input as unknown as PageDataInput;
    if (!url === !urls) throw new Error("page.data reads `url` or `urls`: give one of them");
    // As http.fetch: a url the user typed (a field of mine) is read on its own host too, public addresses only.
    const own = context.ownHost === true && url ? [new URL(url).hostname.toLowerCase()] : [];
    const allowed = [...(context.allowedDomains ?? []), ...own];
    const items: Record<string, unknown>[] = [];
    for (const address of urls ?? [url!]) {
      const read = await this.pages.read(address, allowed, { browser, timeout: timeoutSeconds * 1000 }, (html) => holdsData(pageDataOf(html), types), context);
      items.push(itemOf(address, read));
    }
    const problems = items.filter((item) => item.problem).map((item) => `${String(item.url)}: ${String(item.problem)}`);
    if (failWhenNone && items.every((item) => item.source === null)) throw new ReadFailure("answer", `No page read: ${problems.join("; ")}`);
    return { items, problems };
  }
}

/** A page as an item: what it holds, where it was read (null: not read), and what went wrong. */
function itemOf(url: string, read: PageRead): Record<string, unknown> {
  const empty = { url, title: null, data: [], meta: {}, text: "", source: null };
  switch (read.kind) {
    case "found":
      return { ...page(url, read.html, read.text, read.source), problem: null };
    case "gone":
      return { ...empty, problem: `the page is gone (${read.status})` };
    case "skipped": {
      const why = read.reason === "never" ? `${read.why} (browser: never)` : `${read.why}, and this worker has no browser`;
      return read.html === null ? { ...empty, problem: why } : { ...page(url, read.html, null, "page"), problem: why };
    }
    case "blocked":
      return { ...empty, problem: `${read.why}; in the browser, the site shows a check: ${read.check}` };
    case "none":
      return { ...page(url, read.html, read.text, "browser"), problem: `${read.why}, also in the browser` };
  }
}

function page(url: string, html: string, text: string | null, source: "page" | "browser"): Record<string, unknown> {
  const { title, data, meta } = pageDataOf(html);
  return { url, title, data, meta, text: (text ?? pageText(html)).slice(0, MAX_TEXT), source };
}
