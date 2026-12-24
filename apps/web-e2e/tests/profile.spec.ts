import { expect, test } from "@playwright/test";
import { unique } from "./support";

const pdf = (text: string) => ({ name: `${text}.pdf`, mimeType: "application/pdf", buffer: Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`) });

// M73-T5: the facts a form is filled from, added, edited and deleted (asking first).
test("a fact added, edited, and deleted after asking: kept when the question is dismissed", async ({ page }) => {
  const question = unique("Notice period");
  await page.goto("/profile");
  const facts = page.getByTestId("facts");
  await facts.getByTestId("fact-add").click();
  await facts.getByLabel("Question").fill(question);
  await facts.getByLabel("Answer").fill("1 month");
  await facts.getByRole("button", { name: "Save" }).click();
  const fact = page.getByTestId(`fact-${question}`);
  await expect(fact).toContainText("1 month");

  await fact.getByRole("button", { name: "Edit" }).click();
  await facts.getByLabel("Answer").fill("2 weeks");
  await facts.getByRole("button", { name: "Save" }).click();
  await expect(fact).toContainText("2 weeks");

  page.once("dialog", (dialog) => {
    expect(dialog.message()).toBe(`Delete the fact "${question}: 2 weeks"?`);
    void dialog.dismiss();
  });
  await fact.getByRole("button", { name: "Delete" }).click();
  await expect(fact).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await fact.getByRole("button", { name: "Delete" }).click();
  await expect(fact).toHaveCount(0);
});

// M73-T5: a document's file replaced (the one before stays for what was approved with it), downloaded, and removed.
test("a document: a new file for it, downloaded, then removed after asking", async ({ page }) => {
  const title = unique("Portfolio");
  await page.goto("/profile");
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("File", { exact: true }).setInputFiles(pdf("Portfolio 2025"));
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  const row = page.getByTestId("documents").locator(".list-group-item", { hasText: title });
  await expect(row).toContainText("Portfolio 2025.pdf");

  await row.getByLabel(`New file for ${title}`).setInputFiles(pdf("Portfolio 2026"));
  await expect(page.getByText(`Saved a new file for ${title}`)).toBeVisible();
  await expect(row).toContainText("Portfolio 2026.pdf");
  await expect(row).not.toContainText("Portfolio 2025.pdf");

  const download = page.waitForEvent("download");
  await row.getByTitle("Download").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Portfolio_2026.pdf");

  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain(`Remove ${title}?`);
    void dialog.dismiss();
  });
  await row.getByTitle("Remove").click();
  await expect(row).toContainText("Portfolio 2026.pdf");
  page.once("dialog", (dialog) => void dialog.accept());
  await row.getByTitle("Remove").click();
  await expect(row).toHaveCount(0);
});
