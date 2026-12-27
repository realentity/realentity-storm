import { ANY_OWNER, createPrismaConnection, dataItems } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { unique } from "./support";

// M73-T5: an App's page shows each type on a tab of its own: its count, its items a page of 50 at a time, the removed
// ones on their own, and what a type with none yet says.
test("an App's page: a tab per type with its count, its items in pages of 50, the removed ones, a type with none", async ({ page }) => {
  const name = unique("Shelf");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
      title: { type: text }
  shelf:
    key: name
    fields:
      name: { type: text, required: true }
pages:
  - list: book
  - list: shelf
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  // 55 books kept and 2 removed, as data.save would have left them.
  const db = createPrismaConnection();
  try {
    const { typeId } = await db.client.appType.findUniqueOrThrow({ where: { appId_acronym: { appId, acronym: "book" } } });
    const book = (n: number) => ({
      key: `978-${String(n).padStart(4, "0")}`,
      value: { isbn: `978-${String(n).padStart(4, "0")}`, title: `Book ${n}` },
    });
    await dataItems.createMany(db.client, ANY_OWNER, { typeId }, [
      ...Array.from({ length: 55 }, (_, i) => book(i + 1)),
      ...[90, 91].map((n) => ({ ...book(n), removedAt: new Date() })),
    ]);
  } finally {
    await db.close();
  }

  await page.goto(`/apps/${appId}`);
  // The card of the tabs (the App's map says how many it keeps too).
  const card = page.locator(".card", { has: page.getByRole("tablist") });
  const tabs = card.getByRole("tab");
  await expect(tabs.filter({ hasText: "Book" })).toContainText("55");
  await expect(tabs.filter({ hasText: "Shelf" })).toContainText("0");
  await expect(card.getByText("55 kept")).toBeVisible();
  const rows = card.getByTestId("entities").locator("tbody tr");
  await expect(rows).toHaveCount(50);
  await expect(card.getByText("1–50 of 55")).toBeVisible();
  await card.getByRole("button", { name: "Next" }).click();
  await expect(rows).toHaveCount(5);
  await expect(card.getByText("51–55 of 55")).toBeVisible();
  await expect(card.getByRole("button", { name: "Next" })).toBeDisabled();
  await card.getByRole("button", { name: "Previous" }).click();
  await expect(rows).toHaveCount(50);

  await card.getByLabel("Removed").check();
  await expect(card.getByText("2 removed")).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Book 9");
  await expect(card.getByText(/\d+–\d+ of/)).toHaveCount(0);

  await tabs.filter({ hasText: "Shelf" }).click();
  await expect(tabs.filter({ hasText: "Shelf" })).toHaveAttribute("aria-selected", "true");
  await expect(card.getByText("No Shelf yet: a pipeline of this App saves them with data.save { type: shelf }.")).toBeVisible();
  await card.getByTestId("open-list").click();
  await expect(page).toHaveURL(new RegExp(`/a/${appId}/shelf$`));
});
