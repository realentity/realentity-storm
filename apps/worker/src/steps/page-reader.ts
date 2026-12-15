import { hostMatches } from "@realentity/storm-shared";
import { SendGuard } from "../browser/agent-page";
import { blockingState } from "../browser/blocking";
import { type BrowserPool } from "../browser/browser-pool";
import { reported, requestTo } from "../runner/outside-requests";
import { type StepContext } from "../runner/step-executor";
import { FetchRefused, PublicHttp, USER_AGENT, type HttpFetchOptions } from "./http-steps";

/** Pages are large (a shop's page with its variants: over 500 KB). */
const MAX_BYTES = 4 * 1024 * 1024;
const HEADERS = { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8", "accept-encoding": "gzip, deflate, br" };

export type BrowserUse = "fallback" | "always" | "never";

/**
 * What reading a page gave: `found` the page holds what was looked for (`html`, and in the browser its `text`);
 * `gone` 404 or 410; `skipped` no browser for it (browser: never, or this worker has none), with the plain page if
 * there was one; `blocked` the browser met a check page; `none` the browser opened it and it holds nothing either.
 * `why` says why the plain read wasn't enough.
 */
export type PageRead =
  | { kind: "found"; html: string; text: string | null; source: "page" | "browser" }
  | { kind: "gone"; status: number }
  | { kind: "skipped"; why: string; reason: "never" | "no browser"; html: string | null }
  | { kind: "blocked"; why: string; check: string }
  | { kind: "none"; why: string; html: string; text: string };

/**
 * M78-T1: one page, first without a browser, then (when it refuses a plain request or doesn't hold what is looked
 * for) in the headless browser, whose requests go only to the allowed hosts. Only hosts on `allowed`, never private
 * addresses (PublicHttp); the plain request is in the outside requests' log. Shared by page.data and shop.product.
 */
export class PageReader {
  private readonly http: PublicHttp;

  constructor(
    options: HttpFetchOptions = {},
    private readonly pool?: BrowserPool,
  ) {
    this.http = new PublicHttp(options);
  }

  async read(
    url: string,
    allowed: readonly string[],
    options: { browser: BrowserUse; timeout: number },
    holds: (html: string) => boolean,
    context: Pick<StepContext, "requested">,
  ): Promise<PageRead> {
    let why = "browser: always";
    let plain: string | null = null;
    if (options.browser !== "always") {
      try {
        const get = () => this.http.get(url, HEADERS, allowed, { maxBytes: MAX_BYTES, timeout: options.timeout });
        const response = await reported(context, { ...requestTo(url), method: "GET", using: [] }, get, (r) => r.status);
        if (response.status === 404 || response.status === 410) return { kind: "gone", status: response.status };
        if (response.status >= 200 && response.status <= 299) {
          plain = response.body.toString("utf8");
          if (holds(plain)) return { kind: "found", html: plain, text: null, source: "page" };
          why = "the page has no data";
        } else why = `the site answered ${response.status}`;
      } catch (error) {
        if (error instanceof FetchRefused) throw error;
        why = error instanceof Error ? error.message : String(error);
      }
      if (options.browser === "never") return { kind: "skipped", why, reason: "never", html: plain };
    }
    if (!this.pool) return { kind: "skipped", why, reason: "no browser", html: plain };
    return this.inBrowser(url, allowed, options.timeout, holds, why);
  }

  /** The page in the headless browser, once its scripts ran: its HTML and its text. */
  private async inBrowser(url: string, allowed: readonly string[], timeout: number, holds: (html: string) => boolean, why: string): Promise<PageRead> {
    await this.http.assertPublic(url, allowed);
    const lease = await this.pool!.lease(false, { acceptDownloads: false });
    try {
      const guard = new SendGuard((host) => hostMatches(host, allowed), "explore");
      await guard.install(lease.context);
      const page = await lease.context.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout }).catch((error: unknown) => {
        throw guard.refusedHost ? new FetchRefused(`Refused: ${guard.refusedHost} isn't in the pipeline's allowedDomains`) : error;
      });
      if (guard.refusedHost) throw new FetchRefused(`Refused: ${guard.refusedHost} isn't in the pipeline's allowedDomains`);
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      const check = await blockingState(page);
      if (check) return { kind: "blocked", why, check };
      const html = await page.content();
      const text = (await page.locator("body").innerText({ timeout })).replace(/\s+/g, " ").trim();
      return holds(html) ? { kind: "found", html, text, source: "browser" } : { kind: "none", why, html, text };
    } finally {
      await lease.close();
    }
  }
}
