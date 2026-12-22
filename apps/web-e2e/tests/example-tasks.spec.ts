import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runOf, sendToBot, waitForRun, withTelegramBot } from "./support";

// M73-T6: Tasks through the UI: installed from the gallery, tasks added on its list, the morning's Due run by hand,
// and a task added with /task on the Storm bot (Telegram is a stand-in: src/test-telegram.ts).

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

test("Tasks: added on the list by tag, what is due told in one message, /task on the bot adding one with its tags", async ({ page }) => {
  const appId = await installExample(page, "tasks");
  const add = async (title: string, due: string, tags: string) => {
    await page.goto(`/a/${appId}/task`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await form.getByLabel("Title").fill(title);
    await form.getByLabel("Due").fill(due);
    if (tags) await form.getByLabel("Tag").fill(tags);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
  };
  await add("Pay the rent", inDays(-2), "home");
  await add("Call the bank", inDays(0), "errands");
  await add("Water the plants", inDays(3), "home");
  await add("Old errand", inDays(-5), "errands");
  await page.getByTestId("stage-move").filter({ hasText: "Done" }).click();
  await expect(page.getByTestId("stage-value")).toHaveText("Done");

  // The list by tag, what is due marked, a done one not.
  await page.goto(`/a/${appId}/task`);
  const rows = page.getByTestId("entity-row");
  await expect(page.getByTestId("entity-group").filter({ hasText: "home" })).toHaveText(/^home\s*2$/);
  await expect(page.getByTestId("entity-group").filter({ hasText: "errands" })).toHaveText(/^errands\s*2$/);
  await expect(rows.filter({ hasText: "Pay the rent" }).getByTestId("due-badge")).toHaveText("overdue");
  await expect(rows.filter({ hasText: "Call the bank" }).getByTestId("due-badge")).toHaveText("today");
  await expect(rows.filter({ hasText: "Water the plants" }).getByTestId("due-badge")).toHaveCount(0);
  await expect(rows.filter({ hasText: "Old errand" }).getByTestId("due-badge")).toHaveCount(0);

  // Due, run by hand: the open ones due today or before, the overdue first, in one message.
  await page.goto(`/pipelines/${await pipelineIdOf(page, appId, "Due")}`);
  await page.getByTestId("run-now").click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const due = await waitForRun(page, page.url().split("/").pop()!, "DONE");
  expect(due.steps.find((s) => s.stepKey === "tell")!.input).toEqual({
    text: `Due: • Pay the rent (since ${inDays(-2)})\n• Call the bank`,
  });

  // From Telegram, switched on: /task with #tags adds a task, and the bot says so.
  const fromTelegram = await pipelineIdOf(page, appId, "From Telegram");
  await page.goto(`/pipelines/${fromTelegram}`);
  await page.getByTestId("enable-pipeline").click();
  await expect(page.getByTestId("enable-pipeline")).toBeChecked();
  try {
    await withTelegramBot(page, async () => {
      await sendToBot(page, "/task Buy milk #errands #shop");
      await expect
        .poll(async () => ((await (await page.request.get(`/api/runs?pipelineId=${fromTelegram}`)).json()) as { runId: string }[]).length, {
          timeout: 20_000,
        })
        .toBe(1);
      const [{ runId }] = (await (await page.request.get(`/api/runs?pipelineId=${fromTelegram}`)).json()) as { runId: string }[];
      await waitForRun(page, runId, "DONE");
      expect((await runOf(page, runId)).steps.find((s) => s.stepKey === "added")!.input).toEqual({ text: "Added: Buy milk" });
    });
  } finally {
    await page.request.patch(`/api/pipelines/${fromTelegram}`, { data: { enabled: false } });
  }
  await page.goto(`/a/${appId}/task`);
  const milk = rows.filter({ hasText: "Buy milk" });
  await expect(milk.first().getByTestId("value-chips")).toHaveText(/errands.*shop/);
  await expect(page.getByTestId("entity-group").filter({ hasText: "shop" })).toBeVisible();
});
