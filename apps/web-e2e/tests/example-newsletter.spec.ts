import { expect, test } from "@playwright/test";
import { installExample, openGate, pipelineIdOf, waitForRun, withMailbox } from "./support";

// M73-T6: Newsletter through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: a link
// forwarded with #link, a reply asking to stop, an Unsubscribe button's email, a bounce, an offer), five Subscribers
// and a Feed added on their pages; Collect now: the links kept, the three addresses left out; Write the issue now: two
// links picked, the issue written and sent to the two left once approved, the links used and skipped.
test("Newsletter: links collected, unsubscribes and a bounce left out; the issue from the links picked, sent to the rest once approved", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "news", async () => {
    const appId = await installExample(page, "newsletter");
    const issue = await pipelineIdOf(page, appId, "Write the issue");
    const pressed = async (button: string) => {
      await page.getByRole("button", { name: button }).click();
      await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
      return page.url().split("/").pop()!;
    };
    const add = async (type: string, values: [string, string][]) => {
      await page.goto(`/a/${appId}/${type}`);
      await page.getByTestId("add-entity").click();
      const form = page.getByTestId("add-form");
      for (const [label, value] of values) await form.getByLabel(label, { exact: true }).fill(value);
      await form.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: values.find(([label]) => label === "Name")![1] })).toBeVisible();
    };

    // The issue's name and address on its pipeline's page.
    await page.goto(`/pipelines/${issue}`);
    const needs = page.getByTestId("needs-card");
    await needs.getByTestId("need-text-title").fill("Weekly links");
    await needs.getByRole("button", { name: "Save Your newsletter's name" }).click();
    await needs.getByTestId("need-text-list_address").fill("list@news.example");
    await needs.getByRole("button", { name: /^Save The address the issue is sent from/ }).click();
    await expect(needs.getByTestId("needs-missing")).toHaveCount(0);

    for (const name of ["Ann", "Ben", "Cat", "Dan", "Eve"])
      await add("subscriber", [
        ["Email", `${name.toLowerCase()}@mail.example`],
        ["Name", name],
      ]);
    await add("feed", [
      ["Url", "https://feeds.example/blog.atom"],
      ["Name", "Dev blog"],
    ]);

    // Collected: the forwarded link and the feed's two items; Ben and Dan unsubscribed, Cat bounced.
    await page.goto(`/a/${appId}/link`);
    await waitForRun(page, await pressed("Collect now"), "DONE");
    await page.goto(`/a/${appId}/link`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "A guide to Postgres indexes" })).toContainText("email");
    await page.goto(`/a/${appId}/unsubscribed`);
    await expect(rows).toHaveText([/dan@mail\.example/, /ben@mail\.example/]);
    await page.goto(`/a/${appId}/bounced`);
    await expect(rows).toHaveText([/cat@mail\.example.*5\.1\.1/]);

    // The issue: two of the three links picked, written, one email each to Ann and Eve.
    await page.goto(`/a/${appId}/link`);
    const runId = await pressed("Write the issue now");
    await openGate(page, "Write the issue", "pick");
    const items = page.getByTestId("review-items").locator("label");
    await expect(items).toHaveCount(3);
    await page.getByRole("button", { name: "None" }).click();
    for (const title of ["A guide to Postgres indexes", "v1.0.0"]) await items.filter({ hasText: title }).getByRole("checkbox").check();
    await page.getByTestId("approve-selection").click();
    await expect(page.getByTestId("decision")).toBeVisible();
    await page.goto("/inbox");
    const batch = page.getByTestId("batch").filter({ hasText: "send" });
    await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
    for (const tick of await batch.getByTestId("batch-from-data-tick").all()) await tick.check();
    await batch.getByTestId("batch-approve").click();
    const run = await waitForRun(page, runId, "DONE");
    const sent = run.steps.filter((s) => s.stepKey === "send" && s.status === "DONE").map((s) => s.input as Record<string, string>);
    expect(sent.map((m) => m.to).sort()).toEqual(["ann@mail.example", "eve@mail.example"]);
    expect(sent[0]).toMatchObject({
      subject: expect.stringMatching(/^Weekly links · \d{4}-\d{2}-\d{2}$/),
      listUnsubscribe: "mailto:list@news.example?subject=unsubscribe",
    });
    expect(sent[0].body).toMatch(/^Hello (Ann|Eve),\n\n[\s\S]+To stop, reply to this email with the word unsubscribe\.$/);

    // The Issue sent to two; the links picked used in it, the other skipped.
    await page.goto(`/a/${appId}/issue`);
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Weekly links");
    await expect(rows.getByRole("cell", { name: "2", exact: true })).toHaveCount(2);
    await expect(rows.getByRole("cell", { name: "Sent", exact: true })).toHaveCount(1);
    await page.goto(`/a/${appId}/link`);
    await expect(rows.getByRole("cell", { name: "Used", exact: true })).toHaveCount(2);
    await expect(rows.filter({ hasText: "v2.0.0" }).getByRole("cell", { name: "Skipped", exact: true })).toHaveCount(1);
  });
});
