import { createPrismaConnection } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { TEST_BOT } from "../src/test-telegram";
import { authenticatorCode, createPipeline, startRun, unique } from "./support";

// M61: Settings in pages: AI, Email, Google, Telegram, Runs & browser
test("Settings opens on AI; each tab is a page of its own; the old #email and #google links still land", async ({ page }) => {
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/settings\/ai$/);
  await expect(page.getByTestId("models")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Monthly LLM budget" })).toBeVisible();
  await expect(page.getByTestId("settings-ai")).toHaveClass(/active/);
  // The other pages' cards aren't on this one.
  await expect(page.getByTestId("email-accounts")).toHaveCount(0);
  await expect(page.getByTestId("telegram-approvals")).toHaveCount(0);

  const pages = [
    { tab: "email", shows: page.getByTestId("email-accounts") },
    { tab: "google", shows: page.getByTestId("google-accounts") },
    { tab: "telegram", shows: page.getByTestId("telegram-approvals") },
    { tab: "runs", shows: page.getByRole("heading", { name: "Global rate limits" }) },
  ];
  for (const { tab, shows } of pages) {
    await page.getByTestId(`settings-${tab}`).click();
    await expect(page).toHaveURL(new RegExp(`/settings/${tab}$`));
    await expect(shows).toBeVisible();
    await expect(page.getByTestId("models")).toHaveCount(0);
  }
  await expect(page.getByTestId("telegram-approvals")).toHaveCount(0);

  await page.goto("/settings#email");
  await expect(page).toHaveURL(/\/settings\/email$/);
  await expect(page.getByTestId("email-accounts")).toBeVisible();
  // Back from Google's consent screen with an old address: the outcome in the query is kept.
  // (the Google page says so, then takes it out of the address)
  await page.goto("/settings?google=connected#google");
  await expect(page.getByText("Google connected")).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/google$/);
  await expect(page.getByTestId("google-accounts")).toBeVisible();
  await page.goto("/settings/nothing-here");
  await expect(page).toHaveURL(/\/settings\/ai$/);
});

// M72-T5: what a builder message and a chat may cost; tokens for a model without a price
test("AI: the builder's limits, saved and kept", async ({ page }) => {
  const before = (await (await page.request.get("/api/settings")).json()) as { builderMessageMaxUsd: number; builderChatMaxUsd: number };
  expect(before).toMatchObject({ builderMessageMaxUsd: 1, builderChatMaxUsd: 5 });
  try {
    await page.goto("/settings/ai");
    const card = page.getByTestId("builder-limit");
    await expect(card.getByLabel("Builder message limit in USD")).toHaveValue("1");
    await expect(card.getByLabel("Builder chat tokens")).toHaveValue("2000000");
    await card.getByLabel("Builder message limit in USD").fill("0");
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled();
    await card.getByLabel("Builder message limit in USD").fill("1.5");
    await card.getByLabel("Builder chat limit in USD").fill("7.25");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Builder chat limits saved")).toBeVisible();
    await page.reload();
    await expect(card.getByLabel("Builder message limit in USD")).toHaveValue("1.5");
    await expect(card.getByLabel("Builder chat limit in USD")).toHaveValue("7.25");
  } finally {
    await page.request.put("/api/settings", { data: { builderMessageMaxUsd: null, builderChatMaxUsd: null, builderChatMaxTokens: null } });
  }
});

// M62: the model servers on the AI page; the models chosen from them
test("AI: Claude among the model servers; a task's effort chosen, then reset; a server switched off and on", async ({ page }) => {
  await page.goto("/settings/ai");
  const servers = page.getByTestId("model-servers");
  const claude = servers.getByTestId("model-server").filter({ hasText: "Claude" });
  await expect(claude).toContainText("Claude API");
  await expect(claude).toContainText("key …-key");
  await expect(page.getByTestId("default-model")).toBeVisible();

  const row = page.getByTestId("models").getByRole("row").filter({ hasText: "llm.summarize" });
  await row.getByLabel("llm.summarize effort").selectOption("high");
  await expect(row).toContainText("chosen here");
  await expect(row.getByLabel("llm.summarize effort")).toHaveValue("high");
  await row.getByRole("button", { name: "Reset" }).click();
  await expect(row).toContainText("built-in default");
  await expect(row.getByLabel("llm.summarize effort")).toHaveValue("medium");

  // Off: its models can't be chosen; on again.
  // The switch follows the saved state: it changes once the server is switched off.
  await claude.getByLabel("Claude on").click();
  await expect(claude.getByLabel("Claude on")).not.toBeChecked();
  await expect(page.getByTestId("models").getByLabel("llm.summarize model").locator("optgroup")).toHaveAttribute("label", "Claude (off)");
  await claude.getByLabel("Claude on").click();
  await expect(claude.getByLabel("Claude on")).toBeChecked();
  await expect(page.getByTestId("models").getByLabel("llm.summarize model").locator("optgroup")).toHaveAttribute("label", "Claude");
});

test("AI: a model server's address and key are saved only with the authenticator code", async ({ page }) => {
  await page.goto("/settings/ai");
  await page.getByTestId("model-server-add").click();
  const dialog = page.getByRole("dialog");
  // Claude is set up already: the form offers a server of your own.
  await expect(dialog.getByTestId("model-server-kind-openai")).toBeChecked();
  await expect(dialog.getByTestId("model-server-url")).toHaveValue("http://host.docker.internal:11434/v1");
  await expect(dialog.getByTestId("model-server-code")).toBeVisible();
  await expect(dialog.getByTestId("model-server-save")).toBeDisabled();
  await dialog.getByTestId("model-server-code").fill("12ab");
  await expect(dialog.getByTestId("model-server-code")).toHaveValue("12");
  await expect(dialog.getByTestId("model-server-save")).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

// Opened before the servers were loaded, the form chose Claude, which was set up already and couldn't be added again.
test("AI: a model server is added only once the servers are loaded, so the form offers what can be added", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/integrations", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/settings/ai");
  const add = page.getByTestId("model-server-add");
  await expect(add).toBeVisible();
  await expect(add).toBeDisabled();
  release();
  await add.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("model-server-kind-openai")).toBeChecked();
  await expect(dialog.getByTestId("model-server-name")).toHaveValue("Ollama");
});

test("Telegram: the morning brief switched off and on again on its page", async ({ page }) => {
  await page.goto("/settings/telegram");
  const brief = page.getByTestId("morning-brief");
  await expect(brief).toBeChecked();
  await brief.click();
  await expect(brief).not.toBeChecked();
  await page.reload();
  await expect(page.getByTestId("morning-brief")).not.toBeChecked();
  await page.getByTestId("morning-brief").click();
  await expect(page.getByTestId("morning-brief")).toBeChecked();
});

// M63: the Storm bot, the hooks address, Google's OAuth client and the run limits in Settings, not .env.
test("Telegram: the bot is set up with its token, chat and webhook secret, and the code; the hooks address is saved", async ({ page }) => {
  await page.goto("/settings/telegram");
  await expect(page.getByTestId("telegram-not-set-up")).toBeVisible();
  await page.getByTestId("telegram-edit").click();
  const dialog = page.getByRole("dialog");
  // A first secret is generated unless one is pasted; the code is asked for.
  await expect(dialog.getByTestId("telegram-webhook-generate")).toBeChecked();
  await expect(dialog.getByTestId("telegram-code")).toBeVisible();
  await dialog.getByTestId("telegram-token").fill(`123456:${"a".repeat(35)}`);
  await dialog.getByTestId("telegram-chat").fill("4242");
  await expect(dialog.getByTestId("telegram-save")).toBeDisabled();
  await dialog.getByTestId("telegram-webhook-paste").check({ force: true }); // Tabler's label covers the radio
  await dialog.getByTestId("telegram-webhook-secret").fill("too-short");
  await dialog.getByTestId("telegram-code").fill("123456");
  await expect(dialog.getByTestId("telegram-save")).toBeDisabled();
  await dialog.getByTestId("telegram-webhook-secret").fill("s".repeat(40));
  await expect(dialog.getByTestId("telegram-save")).toBeEnabled();
  // Registering offers the hooks address + /telegram once it is set.
  await dialog.getByTestId("telegram-register").check();
  await expect(dialog.getByTestId("telegram-register-url")).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  const hooks = page.getByTestId("hooks-address");
  await hooks.getByLabel("Hooks address").fill("https://hooks.example.com/hooks/");
  await hooks.getByRole("button", { name: "Save" }).click();
  await expect(hooks.getByLabel("Hooks address")).toHaveValue("https://hooks.example.com/hooks");
  await page.getByTestId("telegram-edit").click();
  await page.getByRole("dialog").getByTestId("telegram-register").check();
  await expect(page.getByRole("dialog").getByTestId("telegram-register-url")).toHaveValue("https://hooks.example.com/hooks/telegram");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await hooks.getByLabel("Hooks address").fill("");
  await hooks.getByRole("button", { name: "Save" }).click();
  await expect(hooks.getByLabel("Hooks address")).toHaveValue("");
});

test("Google: the OAuth client is set up above the accounts, with its secret and the code", async ({ page }) => {
  await page.goto("/settings/google");
  const client = page.getByTestId("google-client");
  await expect(client.getByTestId("google-client-not-set")).toBeVisible();
  await expect(client).toContainText("/api/google/callback");
  await expect(page.getByTestId("google-setup")).toContainText("OAuth client above");
  await client.getByTestId("google-client-edit").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByTestId("google-client-id").fill("123-abc.apps.googleusercontent.com");
  await expect(dialog.getByTestId("google-client-save")).toBeDisabled();
  await dialog.getByTestId("google-client-secret").fill("GOCSPX-made-up-secret");
  await expect(dialog.getByTestId("google-client-save")).toBeDisabled();
  await dialog.getByTestId("google-client-code").fill("12345");
  await expect(dialog.getByTestId("google-client-save")).toBeDisabled();
  await dialog.getByTestId("google-client-code").fill("123456");
  await expect(dialog.getByTestId("google-client-save")).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
});

test("Runs & browser: the run limits saved, and back to their defaults", async ({ page }) => {
  await page.goto("/settings/runs");
  const limits = page.getByTestId("run-limits");
  await expect(limits.getByLabel("Keep run files")).toHaveValue("90");
  await expect(limits.getByLabel("Wait in the live view")).toHaveValue("30");
  await expect(limits.getByLabel("Largest download")).toHaveValue("25");
  await limits.getByLabel("Wait in the live view").fill("0");
  await expect(limits.getByRole("button", { name: "Save" })).toBeDisabled();
  await limits.getByLabel("Wait in the live view").fill("10");
  await limits.getByLabel("Largest download").fill("50");
  await limits.getByRole("button", { name: "Save" }).click();
  await page.reload();
  await expect(page.getByTestId("run-limits").getByLabel("Wait in the live view")).toHaveValue("10");
  await expect(page.getByTestId("run-limits").getByLabel("Largest download")).toHaveValue("50");
  await page.getByTestId("run-limits").getByLabel("Wait in the live view").fill("30");
  await page.getByTestId("run-limits").getByLabel("Largest download").fill("25");
  await page.getByTestId("run-limits").getByRole("button", { name: "Save" }).click();
  await page.reload();
  await expect(page.getByTestId("run-limits").getByLabel("Largest download")).toHaveValue("25");
});

// M73-T5: what the AI page says was spent, against a budget saved and cleared
test("AI: the last 30 days' spending by step and model; the monthly budget saved, shown against this month, and cleared", async ({
  page,
}) => {
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Spent")}\nsteps:\n  - id: search\n    type: test.search\n    with: { query: spent }\n`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  // What the worker records for a step that called the LLM (no other test records one for test.search).
  const db = createPrismaConnection();
  try {
    await db.client.step.create({
      data: {
        runId: run.runId,
        stepKey: "scored",
        type: "test.search",
        status: "DONE",
        startedAt: new Date(),
        llmUsage: {
          models: ["claude-haiku-5-5"],
          calls: 3,
          inputTokens: 900,
          outputTokens: 60,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.042,
        },
      },
    });
  } finally {
    await db.close();
  }
  try {
    await page.goto("/settings/ai");
    const row = page.getByTestId("spending").locator("tr", { hasText: "test.search" });
    await expect(row.locator("td")).toHaveText(["test.search", "claude-haiku-5-5", "3", "$0.04", /^\d+%$/]);

    const budget = page.getByLabel("Monthly budget in USD");
    await expect(budget).toHaveAttribute("placeholder", "no limit");
    await budget.fill("50");
    await budget.press("Enter");
    await expect(page.getByText("Budget: $50/month")).toBeVisible();
    await expect(page.getByTestId("month-spent")).toContainText(/ of \$50\.00 \(\d+%\)$/);
    // The bar is as full as the share says (0% while little is spent, so not to be seen).
    const percent = /\((\d+)%\)/.exec((await page.getByTestId("month-spent").textContent()) ?? "")?.[1];
    await expect(page.getByLabel("Of the monthly budget")).toHaveAttribute("aria-valuenow", percent!);
    await page.reload();
    await expect(page.getByLabel("Monthly budget in USD")).toHaveValue("50");

    await page.getByLabel("Monthly budget in USD").fill("");
    await page.getByLabel("Monthly budget in USD").press("Enter");
    await expect(page.getByText("Budget cleared")).toBeVisible();
    await expect(page.getByTestId("month-spent")).not.toContainText(" of ");
    await expect(page.getByLabel("Of the monthly budget")).toHaveCount(0);
  } finally {
    await page.request.put("/api/settings", { data: { monthlyBudgetUsd: null } });
  }
});

// M73-T5: a server of your own added with the code, tested while it answers and once it is gone, then removed
test("AI: a model server of your own tested, listing its models, and when it can't be reached; removed, asked first", async ({ page }) => {
  // The server: an OpenAI-compatible API with two models, on this machine.
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(request.url === "/v1/models" ? JSON.stringify({ data: [{ id: "e2e-tiny" }, { id: "e2e-small" }] }) : "{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const name = unique("Own server");
  try {
    await page.goto("/settings/ai");
    await page.getByTestId("model-server-add").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByTestId("model-server-name").fill(name);
    await dialog.getByTestId("model-server-url").fill(`http://${address}/v1`);
    await dialog.getByTestId("model-server-code").fill(await authenticatorCode());
    await dialog.getByTestId("model-server-save").click();
    await expect(page.getByText(`${name} added`)).toBeVisible();
    const own = page.getByTestId("model-server").filter({ hasText: name });
    await expect(own).toContainText(`http://${address}/v1 · no key`);

    await own.getByTestId("model-server-test").click();
    await expect(own.getByTestId("model-server-result")).toHaveText("2 model(s): e2e-small, e2e-tiny");

    await new Promise((resolve) => server.close(resolve));
    await own.getByTestId("model-server-test").click();
    await expect(own.getByTestId("model-server-result")).toHaveText(`It didn't work: The model server (${address}) could not be reached`);

    await own.getByRole("button", { name: `Remove ${name}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await expect(own).toBeVisible();
    await own.getByRole("button", { name: `Remove ${name}` }).click();
    await expect(page.getByRole("dialog")).toContainText("The tasks that chose one of its models go back to the default model");
    await page.getByTestId("model-server-remove").click();
    await expect(page.getByText(`${name} removed`)).toBeVisible();
    await expect(own).toHaveCount(0);
  } finally {
    server.close();
    const servers = (await (await page.request.get("/api/integrations")).json()) as { integrationId: string; name: string }[];
    for (const s of servers.filter((s) => s.name === name)) await page.request.delete(`/api/integrations/${s.integrationId}`);
  }
});

// M73-T5: the bot's Test (Telegram is a stand-in in the browser stack, src/test-telegram.ts)
test("Telegram: the bot set up, its Test says it works and a message went to the chat; removed, asked first", async ({ page }) => {
  await page.goto("/settings/telegram");
  const card = page.getByTestId("telegram-connection");
  await expect(card.getByTestId("telegram-not-set-up")).toBeVisible();
  try {
    await card.getByTestId("telegram-edit").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByTestId("telegram-token").fill(`123456:${"b".repeat(35)}`);
    await dialog.getByTestId("telegram-chat").fill("4242");
    // M73-T9: a code that isn't valid is refused in the form; you stay signed in.
    const code = await authenticatorCode();
    await dialog.getByTestId("telegram-code").fill(String((Number(code) + 1) % 1_000_000).padStart(6, "0"));
    await dialog.getByTestId("telegram-save").click();
    await expect(dialog).toContainText("this one isn't valid");
    await expect(page).toHaveURL(/\/settings\/telegram$/);
    await dialog.getByTestId("telegram-code").fill(code);
    await dialog.getByTestId("telegram-save").click();
    // The generated secret, shown once.
    await expect(page.getByRole("dialog")).toContainText("Shown this once");
    await expect(page.getByTestId("telegram-secret")).toHaveText(/^[0-9a-f]{64}$/);
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await expect(card).toContainText("chat 4242");
    await expect(card.getByTestId("telegram-webhook")).toHaveText("Webhook secret set");

    await card.getByTestId("telegram-test").click();
    await expect(card.getByTestId("telegram-test-result")).toHaveText(`@${TEST_BOT} works: a test message went to your chat.`);

    await card.getByRole("button", { name: "Remove the bot" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await expect(card.getByTestId("telegram-test")).toBeVisible();
    await card.getByRole("button", { name: "Remove the bot" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("The Storm bot is removed")).toBeVisible();
    await expect(card.getByTestId("telegram-not-set-up")).toBeVisible();
  } finally {
    await page.request.delete("/api/telegram/connection");
  }
});

// M73-T5: a global rate limit: refused unless N/day or N/hour; over it, a run waits; removed
test("Runs & browser: a global rate limit on a step, refused when not N/day or N/hour; over it, a run waits until later", async ({
  page,
}) => {
  const name = unique("Limited");
  const pipeline = await createPipeline(
    page,
    `title: ${name}\nsteps:\n  - id: first\n    type: test.send\n    with: { to: ana@acme.test, body: One }\n  - id: second\n    type: test.send\n    with: { to: ana@acme.test, body: Two }\n`,
  );
  // Sent without asking, so the run reaches the limit by itself.
  expect((await page.request.patch(`/api/pipelines/${pipeline.pipelineId}`, { data: { autoApprove: true } })).status()).toBe(200);
  let runId: string | null = null;
  try {
    await page.goto("/settings/runs");
    const limits = page.locator(".card", { has: page.getByRole("heading", { name: "Global rate limits" }) });
    await expect(limits).toContainText("None set.");
    await limits.getByLabel("Step type").selectOption("test.send");
    await limits.getByLabel("Limit").fill("lots");
    await limits.getByLabel("Limit").press("Enter");
    await expect(limits).toContainText('"N/day" or "N/hour"');
    await limits.getByLabel("Limit").fill("1/hour");
    await limits.getByLabel("Limit").press("Enter");
    await expect(page.getByText("test.send: at most 1/hour")).toBeVisible();
    await expect(limits.locator("code", { hasText: "test.send" })).toBeVisible();

    // At most one send an hour, across every pipeline: the second (or both, after other tests' sends) waits.
    runId = (await startRun(page, pipeline.pipelineId)).runId;
    await page.goto(`/runs/${runId}`);
    await expect(page.getByText(/Rate limit of test\.send reached; continues at /)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("run-status")).toContainText("queued");

    await page.goto("/settings/runs");
    await limits.getByTitle("Remove").click();
    await expect(page.getByText("Removed the limit on test.send")).toBeVisible();
    await expect(limits).toContainText("None set.");
  } finally {
    await page.request.put("/api/settings", { data: { rateLimits: {} } });
    if (runId) await page.request.post(`/api/runs/${runId}/abort`);
  }
});
