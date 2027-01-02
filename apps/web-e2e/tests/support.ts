import { acronymFromTitle, type PipelineDetailView, type RunDetailView } from "@realentity/storm-shared";
import { expect, type Page } from "@playwright/test";
import { authenticator } from "otplib";
import { STACK_ENV } from "../src/stack";
import { pdfWithText } from "../src/test-pdf";

export { pdfWithText };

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

/** M73-T6: an example App installed from the gallery on the Apps page; its id. */
export async function installExample(page: Page, example: string): Promise<string> {
  await page.goto("/apps");
  await page.locator(`[data-testid="example-card"][data-example="${example}"]`).getByTestId("example-install").click();
  await page.getByTestId("example-install-confirm").click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname.split("/").pop()!;
}

/** M73-T6: the id of an App's pipeline, by its name on the App (a test's own App: no other has it). */
export async function pipelineIdOf(page: Page, appId: string, name: string): Promise<string> {
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { pipelines: { pipelineId: string; name: string }[] };
  const pipeline = app.pipelines.find((p) => p.name === name);
  expect(pipeline, `${name} in ${app.pipelines.map((p) => p.name).join(", ")}`).toBeTruthy();
  return pipeline!.pipelineId;
}

/** A run as the api has it: its status and each step's input and output. */
export async function runOf(page: Page, runId: string): Promise<RunDetailView> {
  return (await (await page.request.get(`/api/runs/${runId}`)).json()) as RunDetailView;
}

/** Waits until the run has the status (DONE, WAITING_FOR_USER, FAILED, ...). */
export async function waitForRun(page: Page, runId: string, status: string): Promise<RunDetailView> {
  // Another status says why: its summary (the step that failed, and its error).
  const seen = async () => {
    const run = await runOf(page, runId);
    return run.status === status ? status : `${run.status}: ${run.summary ?? ""}`;
  };
  await expect.poll(seen, { timeout: 30_000 }).toBe(status);
  return runOf(page, runId);
}

/** The Inbox entry of a step's proposal, opened once the run reaches it. */
export async function openGate(page: Page, pipelineName: string, stepKey: string): Promise<void> {
  await page.goto("/inbox");
  const link = page.getByRole("link", { name: new RegExp(`${pipelineName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · ${stepKey}`) });
  await expect(link).toBeVisible({ timeout: 20_000 });
  await link.click();
}

/** The made-up chat of the Storm bot in the browser tests, and the webhook secret Telegram would send. */
const BOT_CHAT = 4242;
const BOT_SECRET = "e2e-telegram-webhook-secret-made-up-for-tests";

/**
 * M73-T6: the Storm bot set up for `body` (Telegram is a stand-in, src/test-telegram.ts), removed after it: other tests
 * expect no bot.
 */
export async function withTelegramBot(page: Page, body: () => Promise<void>): Promise<void> {
  const saved = await page.request.put("/api/telegram/connection", {
    data: {
      botToken: `123456:${"e".repeat(35)}`,
      chatId: String(BOT_CHAT),
      webhook: { secret: "paste", value: BOT_SECRET },
      code: await authenticatorCode(),
    },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  try {
    await body();
  } finally {
    await page.request.delete("/api/telegram/connection");
  }
}

/**
 * M73-T6: the bot as the worker sees it: it keeps the integrations it read for 10 s (packages/db/src/integrations.ts), so
 * a step that needs the bot itself (file.keep downloading a file sent with a command) waits that long after it is set up.
 */
export async function workerSeesBot(page: Page): Promise<void> {
  await page.waitForTimeout(10_500);
}

let update = Date.now() % 1_000_000;
/**
 * A message from the user's private chat with the bot, as Telegram posts it to the hooks address. M73-T6: with a photo
 * or a document (a file_id of src/test-telegram.ts' TELEGRAM_FILES), the text is its caption.
 */
export async function sendToBot(
  page: Page,
  text: string,
  file?: { photo: string } | { document: string; name: string; mime: string },
): Promise<void> {
  update++;
  const message = {
    message_id: update,
    from: { id: BOT_CHAT },
    chat: { id: BOT_CHAT, type: "private" },
    date: Math.floor(Date.now() / 1000),
    ...(!file
      ? { text }
      : "photo" in file
        ? { caption: text, photo: [{ file_id: file.photo, file_size: 70 }] }
        : { caption: text, document: { file_id: file.document, file_name: file.name, mime_type: file.mime, file_size: 600 } }),
  };
  const posted = await page.request.post("/api/hooks/telegram", {
    headers: { "x-telegram-bot-api-secret-token": BOT_SECRET },
    data: { update_id: update, message },
  });
  expect(posted.status(), await posted.text()).toBe(200);
}

/**
 * M85: the text the n-th run of a Telegram command's pipeline told (its `tell` step), once the run is done; a failed
 * run says which step failed and why.
 */
export async function toldBy(page: Page, pipelineId: string, n: number): Promise<string> {
  const runs = async () => ((await (await page.request.get(`/api/runs?pipelineId=${pipelineId}`)).json()) as { runId: string }[]).map((r) => r.runId);
  await expect.poll(async () => (await runs()).length, { timeout: 20_000 }).toBe(n);
  const newest = async () => {
    const all = await Promise.all((await runs()).map((id) => runOf(page, id)));
    return all.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  };
  await expect.poll(async () => ["DONE", "FAILED"].includes((await newest()).status), { timeout: 30_000 }).toBe(true);
  const run = await newest();
  expect(run.steps.filter((s) => s.status === "FAILED").map((s) => `${s.stepKey}: ${JSON.stringify(s.error)}`)).toEqual([]);
  return (run.steps.find((s) => s.stepKey === "tell")!.input as { text: string }).text;
}

/** M73-T6: on an App's (or a pipeline's) page, a credential added from a need's slot and chosen for it. */
export async function addCredentialForNeed(page: Page, slot: string, secret: string): Promise<void> {
  const needs = page.getByTestId("needs-card");
  await needs.getByTestId(`need-credential-${slot}`).selectOption({ label: "Add a new one…" });
  const form = page.getByTestId("credential-form");
  await form.getByLabel("Name", { exact: true }).fill(`${slot}-${Date.now().toString(36)}`);
  await page.getByTestId("credential-secret").fill(secret);
  await form.getByRole("button", { name: "Store" }).click();
  await expect(needs.getByTestId(`need-credential-${slot}`)).toHaveValue(/.+/);
}

/** M73-T6: a pipeline turned on from its page, as a user does. */
export async function enablePipeline(page: Page, pipelineId: string): Promise<void> {
  await page.goto(`/pipelines/${pipelineId}`);
  await page.getByTestId("enable-pipeline").click();
  await expect(page.getByTestId("enable-pipeline")).toBeChecked();
}

/** M73-T6: a pipeline started from its page by Run now, as a user does; its run's id. */
export async function runNow(page: Page, pipelineId: string): Promise<string> {
  await page.goto(`/pipelines/${pipelineId}`);
  await page.getByTestId("run-now").click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  return page.url().split("/").pop()!;
}

/**
 * M73-T6: an email account added in Settings and made the default, whose inbox is the App's scripted one
 * (src/test-mail.ts: `inbox` is the start of its address); removed afterwards.
 */
export async function withMailbox(page: Page, inbox: string, body: (address: string) => Promise<void>): Promise<void> {
  const address = `${inbox}-${Date.now().toString(36)}@example.test`;
  await page.goto("/settings/email");
  const card = page.getByTestId("email-accounts");
  await card.getByTestId("email-account-add").click();
  await page.getByLabel("Address").fill(address);
  await page.getByLabel("App password").fill(`made-up-${Date.now()}`);
  await page.getByTestId("email-account-save").click();
  const row = card.getByTestId(`email-account-${address}`);
  await expect(row).toBeVisible();
  const make = card.getByRole("button", { name: `Make ${address} the default` });
  if (await make.isVisible()) await make.click();
  await expect(row).toContainText("default");
  try {
    await body(address);
  } finally {
    const accounts = (await (await page.request.get("/api/email-accounts")).json()) as { emailAccountId: string; address: string }[];
    const mine = accounts.find((a) => a.address === address);
    if (mine) await page.request.delete(`/api/email-accounts/${mine.emailAccountId}`);
  }
}
