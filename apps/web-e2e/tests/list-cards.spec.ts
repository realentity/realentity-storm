import { expect, test } from "@playwright/test";
import { unique } from "./support";

// Row 51: a list as cards: each item's image large across its card, its other columns under it, the title its link;
// an item without the image a card of its text
test("a list as cards: the image large on each, the other columns under it, the title opening the item", async ({ page }) => {
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${unique("Snapshots")}
types:
  snap:
    key: title
    fields:
      title: { type: text, required: true }
      photo: { type: image }
      tags: { type: list, of: text, control: chips }
pages:
  - list: snap
    add: true
    layout: { cards: { size: small } }
    columns: [photo, title, tags]
    filters: [tags]
  - form: snap
    fields: [photo, tags]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  // A 1×1 PNG, made up.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const uploaded = await page.request.post(`/api/apps/${appId}/files`, {
    multipart: { type: "snap", field: "photo", file: { name: "cottage.png", mimeType: "image/png", buffer: png } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const photo: unknown = await uploaded.json();
  for (const values of [{ title: "The cottage", tags: ["cottage"], photo }, { title: "Words only", tags: ["notes"] }]) {
    const added = await page.request.post(`/api/apps/${appId}/pages/snap`, { data: { values } });
    expect(added.status(), await added.text()).toBe(201);
  }

  await page.goto(`/a/${appId}/snap`);
  const cards = page.getByTestId("list-cards");
  await expect(cards).toHaveAttribute("data-size", "small");
  await expect(cards.getByTestId("entity-row")).toHaveCount(2);
  const pictured = cards.getByTestId("entity-row").filter({ hasText: "The cottage" });
  await expect(pictured.getByTestId("card-image").locator("img")).toHaveAttribute("alt", "cottage.png");
  await expect(pictured.getByTestId("card-field")).toContainText("cottage");
  await expect(cards.getByTestId("entity-row").filter({ hasText: "Words only" }).getByTestId("card-image")).toHaveCount(0);
  // The tag filter works on cards as on a table.
  await page.getByTestId("filter-tags").getByRole("button", { name: /notes/ }).click();
  await expect(cards.getByTestId("entity-row")).toHaveCount(1);
  await cards.getByRole("link", { name: "Words only" }).click();
  await expect(page.getByRole("heading", { name: "Words only" })).toBeVisible();
});
