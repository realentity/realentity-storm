import { type AppSummaryView, type TelegramAppBotView } from "@realentity/storm-shared";
import { expect, test, type Page } from "@playwright/test";
import { authenticatorCode, createPipeline, unique, withTelegramBot } from "./support";

const MEMOS_TOKEN = `223344:appbot${"m".repeat(30)}`;
const PAPERS_TOKEN = `334455:appbot${"p".repeat(30)}`;

/** A command pipeline in a small App of its own: its id, and the App's name. */
async function commandApp(page: Page, title: string, command: string): Promise<{ pipelineId: string; app: string }> {
  const pipeline = await createPipeline(
    page,
    `title: ${title}
trigger: { on: telegram.command, command: ${command}, description: "Keep one" }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "{{trigger.text}}" }
`,
  );
  const apps = (await (await page.request.get("/api/apps")).json()) as AppSummaryView[];
  return { pipelineId: pipeline.pipelineId, app: apps.find((a) => a.pipelines.some((p) => p.pipelineId === pipeline.pipelineId))!.name };
}

async function removeBots(page: Page): Promise<void> {
  for (const bot of (await (await page.request.get("/api/telegram/bots")).json()) as TelegramAppBotView[]) await page.request.delete(`/api/telegram/bots/${bot.botId}`);
}

// M80-E1: bots for Apps in Settings → Telegram: added with its Apps and default, shown in the commands, an App on one bot only, removed.
test("Settings → Telegram: a bot for an App, its default command, the commands' bot, an App on one bot only", async ({ page }) => {
  // Three authenticator codes, each a new one (the api takes a code once): up to a minute of waiting for them.
  test.setTimeout(150_000);
  const suffix = Date.now().toString(36).slice(-6);
  const memo = await commandApp(page, unique("Keep a memo"), `m${suffix}`);
  const memos = memo.app;
  const papers = (await commandApp(page, unique("Keep a paper"), `p${suffix}`)).app;

  await page.goto("/settings/telegram");
  // Without the Storm bot, none can be added.
  await expect(page.getByTestId("telegram-bot-add")).toBeDisabled();

  await withTelegramBot(page, async () => {
    try {
      await page.goto("/settings/telegram");
      const card = page.getByTestId("telegram-bots");
      await expect(card.getByTestId("telegram-bots-none")).toBeVisible();

      await card.getByTestId("telegram-bot-add").click();
      await page.getByTestId("telegram-bot-token").fill(MEMOS_TOKEN);
      await page.locator(`[data-testid="telegram-bot-app"][data-app="${memos}"]`).check();
      await page.getByTestId("telegram-bot-default-choice").selectOption(memo.pipelineId);
      await page.getByTestId("telegram-bot-register").uncheck();
      await page.getByTestId("telegram-bot-code").fill(await authenticatorCode());
      await page.getByTestId("telegram-bot-save").click();

      const row = card.getByTestId("telegram-bot");
      await expect(row).toHaveCount(1);
      await expect(row).toContainText("@app223344_e2e_bot");
      await expect(row.getByTestId("telegram-bot-apps")).toHaveText(memos);
      await expect(row.getByTestId("telegram-bot-default")).toContainText(`Without a command: /m${suffix}`);

      // The commands list says where the App's command is; the other App's is on the Storm bot.
      const commands = page.getByTestId("telegram-commands");
      await expect(commands.getByTestId("telegram-command").filter({ hasText: `/m${suffix}` }).getByTestId("telegram-command-bot")).toHaveText("on @app223344_e2e_bot");
      await expect(commands.getByTestId("telegram-command").filter({ hasText: `/p${suffix}` }).getByTestId("telegram-command-bot")).toHaveCount(0);

      // Test: the bot works, and a message from it reached the chat.
      await row.getByTestId("telegram-bot-test").click();
      await expect(row.getByTestId("telegram-bot-test-result")).toContainText("@app223344_e2e_bot works");

      // A second bot: Memos is on the first, so it can't be chosen; Papers can, registered at an address given.
      await card.getByTestId("telegram-bot-add").click();
      await expect(page.locator(`[data-testid="telegram-bot-app"][data-app="${memos}"]`)).toBeDisabled();
      await expect(page.getByTestId("telegram-bot-app-choices")).toContainText(`${memos} · on @app223344_e2e_bot`);
      await page.getByTestId("telegram-bot-token").fill(PAPERS_TOKEN);
      await page.locator(`[data-testid="telegram-bot-app"][data-app="${papers}"]`).check();
      await page.getByTestId("telegram-bot-secret").fill("e2e-telegram-webhook-secret-made-up-for-tests");
      await page.getByTestId("telegram-bot-url").fill("https://hooks.example.com/hooks/telegram/papers");
      await page.getByTestId("telegram-bot-code").fill(await authenticatorCode());
      await page.getByTestId("telegram-bot-save").click();
      await expect(row).toHaveCount(2);
      const second = row.filter({ hasText: "@app334455_e2e_bot" });
      await expect(second.getByTestId("telegram-bot-default")).toContainText("No default command · registered at https://hooks.example.com/hooks/telegram/papers");

      // Removed, asking first: its App is back on the Storm bot.
      await second.getByRole("button", { name: "Remove @app334455_e2e_bot" }).click();
      await expect(page.getByRole("dialog")).toContainText(`${papers} go back to the Storm bot`);
      await page.getByTestId("telegram-bot-remove").click();
      await expect(row).toHaveCount(1);
    } finally {
      await removeBots(page);
    }
  });
});
