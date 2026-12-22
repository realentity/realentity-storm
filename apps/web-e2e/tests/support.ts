import { acronymFromTitle, type PipelineDetailView, type RunDetailView } from "@realentity/storm-shared";
import { expect, type Page } from "@playwright/test";
import { authenticator } from "otplib";
import { STACK_ENV } from "../src/stack";

/** A name no other test (or earlier run against a reused database) has. */
export const unique = (prefix: string): string => `${prefix} ${Date.now().toString(36)}`;

/** M74-T2c1: the acronym an App with this title gets when made (a unique title's is free): how a pipeline names it. */
export const acronymOf = (title: string): string => acronymFromTitle(title)!;

/** Two recruiters from test.search; replying to each is a side effect, so the compiler puts a gate before it. */
export const REPLIES = (name: string, trigger = "manual") => `title: ${name}
trigger: ${trigger}
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: reply
    type: test.send
    forEach: "{{search.items}}"
    with: { to: "{{item.recruiter}}", body: "Thanks for {{item.title}}" }
`;

/**
 * Through the web app's /api proxy, with the browser's session cookie. M77-T3c1: every pipeline is in an App: one whose
 * text names none is saved in a new App of its own, as the editor offers.
 */
export async function createPipeline(page: Page, source: string): Promise<PipelineDetailView> {
  const newApp = !/^app:/m.test(source);
  const response = await page.request.post("/api/pipelines", { data: { source, ...(newApp ? { newApp } : {}) } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as PipelineDetailView;
}

/**
 * M72-T10: the pipelines an App's buttons run, chosen for them by id, as a selector does; for an App saved ahead of
 * them, whose buttons then start none.
 */
export async function chooseForButtons(page: Page, appId: string, source: string, pipelines: Record<string, string>): Promise<void> {
  const response = await page.request.put(`/api/apps/${appId}`, { data: { source, bindings: { pipelines } } });
  expect(response.status(), await response.text()).toBe(200);
}

export async function startRun(page: Page, pipelineId: string): Promise<RunDetailView> {
  const response = await page.request.post(`/api/pipelines/${pipelineId}/runs`, { data: {} });
  expect(response.status(), await response.text()).toBe(202);
  return (await response.json()) as RunDetailView;
}

/** Opens the inbox entry of one item's proposal (it appears once the worker reaches the gate). */
export async function openProposal(page: Page, pipelineName: string, stepKey: string, item: number): Promise<void> {
  await page.goto("/inbox");
  await page.getByRole("link", { name: new RegExp(`${escape(pipelineName)} · ${stepKey} #${item}\\b`) }).click();
  await expect(page.getByRole("heading", { name: new RegExp(`${stepKey}\\s*#${item}`) })).toBeVisible();
}

/** The timeline row of one forEach item of a step. */
export function stepRow(page: Page, type: string, item: number) {
  return page
    .getByTestId("timeline")
    .locator("tr", { hasText: type })
    .filter({ hasText: `item #${item}` });
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Opens one of an App's pages as a user does: from Home, the tile of the App that has it, then its tab. */
export async function openAppPage(page: Page, label: string): Promise<void> {
  await page.goto("/");
  await page.getByTestId("app-tile").filter({ hasText: label }).click();
  const tab = page.getByTestId("app-tab").filter({ hasText: new RegExp(`^${escape(label)}$`) });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-current", "page");
}

/** A one-page PDF whose text layer says `text` (offsets computed, so a real parser reads it), as the worker's tests have. */
export function pdfWithText(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

let lastCode = "";
/**
 * An authenticator code for what is saved only with one (a model server, the bot): the api takes each code once, so a
 * second in the same 30 s waits for the next.
 */
export async function authenticatorCode(): Promise<string> {
  const secret = process.env[STACK_ENV.totpSecret];
  expect(secret, "set by the global setup").toBeTruthy();
  if (authenticator.generate(secret!) === lastCode)
    await new Promise((resolve) => setTimeout(resolve, authenticator.timeRemaining() * 1000 + 500));
  lastCode = authenticator.generate(secret!);
  return lastCode;
}
