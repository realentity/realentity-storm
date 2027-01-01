import { expect, test } from "@playwright/test";
import { installExample, waitForRun, withMailbox } from "./support";

// M83-T4: Newsletter digest through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts:
// two letters of DB Weekly, one sent from its address in capitals, one of Frontend Focus, a friend's email); Collect
// now: the three letters kept under their two senders, the friend's left out; Frontend Focus muted on its page; Write
// the digest now: DB Weekly's two in it, Frontend Focus's not; every letter digested, so the next digest has none.
test("Newsletter digest: letters kept by sender, a muted one left out of the digest, all digested", async ({ page }) => {
  test.setTimeout(120_000);
  await withMailbox(page, "letters", async () => {
    const appId = await installExample(page, "newsletter-digest");
    const pressed = async (button: string) => {
      await page.goto(`/a/${appId}/letter`);
      await page.getByRole("button", { name: button }).click();
      await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
      return waitForRun(page, page.url().split("/").pop()!, "DONE");
    };

    await pressed("Collect now");
    await page.goto(`/a/${appId}/letter`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "Lunch on Friday?" })).toHaveCount(0);
    await page.goto(`/a/${appId}/newsletter`);
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("DB Weekly");

    // Frontend Focus muted on its page.
    await rows.getByRole("link", { name: "Frontend Focus", exact: true }).click();
    const form = page.getByTestId("entity-form");
    await form.getByLabel("Muted", { exact: true }).selectOption("true");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form.getByLabel("Muted", { exact: true })).toHaveValue("true");

    const digest = await pressed("Write the digest now");
    const told = digest.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^This week's newsletters:\n\n/);
    expect(told[0]).toContain("DB Weekly #200");
    expect(told[0]).toContain("DB Weekly #201");
    expect(told[0]).not.toContain("Frontend Focus");

    await page.goto(`/a/${appId}/letter`);
    await expect(rows.getByRole("cell", { name: "Digested", exact: true })).toHaveCount(3);
    const next = await pressed("Write the digest now");
    expect(next.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE")).toHaveLength(0);
  });
});
