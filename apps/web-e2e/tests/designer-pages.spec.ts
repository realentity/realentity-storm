import { expect, test, type Page } from "@playwright/test";
import { unique } from "./support";

// M73-T5: the parts of the App designer no browser test had used: a state moved and removed, a type's stages removed,
// the full-size diagram; a list's tab, New and Removed, an entity page's sections, a form's fields, a page back to its
// default, and the preview.

const TASKS = (title: string) => `title: ${title}
types:
  task:
    key: title
    stages:
      field: status
      initial: open
      states: [open, waiting, done]
      moves:
        - { from: open, to: [waiting, done] }
        - { from: waiting, to: [done] }
    fields:
      title: { type: text, required: true }
      notes: { type: longtext }
      hours: { type: number }
pages:
  - list: task
`;

/** The designer opened on a new App with this YAML. */
async function designing(page: Page, source: string): Promise<void> {
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(source);
  await expect(page.getByTestId("app-check")).toContainText("No problems");
}

async function yaml(page: Page, back: string): Promise<string> {
  await page.getByTestId("tab-yaml").click();
  const source = await page.getByTestId("app-source").inputValue();
  await page.getByTestId(back).click();
  return source;
}

test("a state moved earlier and removed, the diagram full size, then the type's stages removed after asking", async ({ page }) => {
  await designing(page, TASKS(unique("Tasks")));
  await page.getByTestId("tab-stages").click();
  await page.getByRole("button", { name: "Move done earlier" }).click();
  expect(await yaml(page, "tab-stages")).toContain("      states: [open, done, waiting]\n");
  // A state removed takes its moves with it.
  await page.getByRole("button", { name: "Remove waiting" }).click();
  expect(await yaml(page, "tab-stages")).toContain(
    "      states: [open, done]\n      moves:\n        - { from: open, to: [done] }\n    fields:",
  );

  await page.getByTestId("stages-full-open").click();
  const full = page.getByTestId("stages-full");
  await expect(full).toBeVisible();
  await expect(full.getByTestId("stages-diagram")).toBeVisible();
  await full.getByTestId("stages-zoom-in").click();
  await page.getByTestId("stages-full-close").click();
  await expect(full).toHaveCount(0);

  page.once("dialog", (dialog) => void dialog.dismiss());
  await page.getByTestId("remove-stages").click();
  expect(await yaml(page, "tab-stages")).toContain("    stages:");
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toBe("Remove task's stages?");
    void dialog.accept();
  });
  await page.getByTestId("remove-stages").click();
  const source = await yaml(page, "tab-stages");
  expect(source).not.toContain("stages:");
  expect(source).toContain("    key: title\n    fields:\n");
  await expect(page.getByTestId("add-stages")).toBeVisible();
});

test("a list without its tab, with New and a Removed tab; the entity page in sections; the form's fields; the preview", async ({
  page,
}) => {
  await designing(page, TASKS(unique("Tasks")));
  await page.getByTestId("tab-pages").click();
  await page.getByTestId("page-menu").uncheck();
  // M73-T5: "Added by hand" wrote `add`, which the list page refused: the box never ticked.
  await page.getByTestId("page-add").check();
  await expect(page.getByTestId("page-add")).toBeChecked();
  await page.getByTestId("page-removed").check();
  expect(await yaml(page, "tab-pages")).toContain("  - list: task\n    menu: false\n    add: true\n    removed: true\n");
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  // The entity page in sections, the first renamed; then back to its default.
  await page.getByTestId("add-section").click();
  const section = page.getByTestId("page-section").first();
  const name = section.getByRole("textbox").first();
  await name.fill("About");
  await name.press("Enter");
  expect(await yaml(page, "tab-pages")).toContain(
    "  - view: task\n    sections:\n      - { title: About, fields: [title, notes, hours, status] }\n",
  );
  await page.getByTestId("page-view").getByTestId("page-default").click();
  expect(await yaml(page, "tab-pages")).not.toContain("- view: task");

  // A type added by hand has a form: the fields asked for, besides its key.
  const form = page.getByTestId("page-form");
  await form.getByTestId("page-form-fields-add").selectOption("hours");
  expect(await yaml(page, "tab-pages")).toContain("  - form: task\n    fields: [hours]\n");

  // The preview, open to begin with, folded away and back.
  await expect(page.getByTestId("page-preview")).toBeVisible();
  await page.getByTestId("toggle-preview").click();
  await expect(page.getByTestId("toggle-preview")).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("page-preview")).toHaveCount(0);
  await page.getByTestId("toggle-preview").click();
  await expect(page.getByTestId("page-preview")).toBeVisible();
});

// Row 51: a list shown as cards, chosen on the Pages tab: written into the YAML, drawn so in the preview, a table again
test("a list as cards: its size chosen on the Pages tab, written and drawn so in the preview; a table again", async ({ page }) => {
  await designing(page, TASKS(unique("Tasks")));
  await page.getByTestId("tab-pages").click();
  await expect(page.getByTestId("page-layout")).toHaveValue("table");
  await page.getByTestId("page-layout").selectOption("large");
  expect(await yaml(page, "tab-pages")).toContain("  - list: task\n    layout: { cards: { size: large } }\n");
  await expect(page.getByTestId("app-check")).toContainText("No problems");
  await expect(page.getByTestId("page-preview").getByTestId("list-cards")).toHaveAttribute("data-size", "large");
  await page.getByTestId("page-layout").selectOption("medium");
  expect(await yaml(page, "tab-pages")).toContain("  - list: task\n    layout: cards\n");
  await page.getByTestId("page-layout").selectOption("table");
  expect(await yaml(page, "tab-pages")).not.toContain("layout:");
  await expect(page.getByTestId("page-preview").getByTestId("list-cards")).toHaveCount(0);
});
