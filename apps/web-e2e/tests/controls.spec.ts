import { expect, test, type Page } from "@playwright/test";
import { acronymOf, createPipeline, openAppPage, startRun, unique } from "./support";

/** The calendar of a list opened while it has no items, and what saves one for each of these days. */
async function emptyCalendar(page: Page) {
  const name = unique("Plans");
  const label = `Plans ${name.split(" ")[1]}`;
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  plan:
    key: id
    fields:
      id: { type: text, required: true }
      due: { type: date, control: calendar }
pages:
  - list: plan
    menu: { label: "${label}" }
    filters: [due]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const save = async (...days: string[]) => {
    const pipeline = await createPipeline(
      page,
      `title: ${unique("Plan reader")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: plan
      items:
${days.map((day) => `        - { id: "${day}", due: "${day}" }\n`).join("")}`,
    );
    await startRun(page, pipeline.pipelineId);
  };
  await openAppPage(page, label);
  const calendar = page.getByTestId("filter-due");
  const month = calendar.getByTestId("calendar-month");
  await expect(month).toBeVisible();
  await expect(month).not.toHaveText("March 2024");
  return { calendar, month, save };
}

test("a calendar opened before there are items shows the latest marked day's month once they come, and stays there", async ({ page }) => {
  const { calendar, month, save } = await emptyCalendar(page);
  const rows = page.getByTestId("entity-row");
  await save("2024-02-05", "2024-03-14");
  await expect(rows).toHaveCount(2, { timeout: 20_000 });
  await expect(month).toHaveText("March 2024");
  // A later day marked doesn't move it.
  await save("2024-05-20");
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  await expect(month).toHaveText("March 2024");
  // A day picked and cleared in another month leaves it there.
  await calendar.getByRole("button", { name: "Previous month" }).click();
  await calendar.locator('[data-day="2024-02-05"]').click();
  await expect(rows).toHaveCount(1);
  await calendar.locator('[data-day="2024-02-05"]').click();
  await expect(rows).toHaveCount(3);
  await expect(month).toHaveText("February 2024");
});

test("a calendar's month chosen before there are items stays when they come", async ({ page }) => {
  const { calendar, month, save } = await emptyCalendar(page);
  const first = await month.textContent();
  await calendar.getByRole("button", { name: "Next month" }).click();
  await expect(month).not.toHaveText(first!);
  const chosen = (await month.textContent())!;
  await save("2024-03-14");
  await expect(page.getByTestId("entity-row")).toHaveCount(1, { timeout: 20_000 });
  await expect(month).toHaveText(chosen);
});

// M65-I3: a list's controls from YAML: tags as chips (several picked), a calendar of days, buttons; the filter and the
// search in the link, so a link opens the list as it was.
test("a list filters by chips, a calendar day and buttons, and opens from its link filtered", async ({ page }) => {
  const name = unique("Notes");
  const label = `Notes ${name.split(" ")[1]}`;
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
icon: bookmark
types:
  note:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text, required: true }
      tags: { type: list, of: text, control: chips }
      due: { type: date, control: calendar }
      kind: { type: enum, values: [idea, note], control: buttons }
pages:
  - list: note
    menu: { label: "${label}" }
    columns: [title, tags, due, kind]
    sort: title
    filters: [tags, due, kind]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Note reader")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: note
      items:
        - { id: a, title: Alpha, tags: [home, work], due: "2026-11-10", kind: idea }
        - { id: b, title: Beta, tags: [Home], due: "2026-11-20", kind: note }
        - { id: c, title: Gamma, due: "2026-10-05", kind: note }
`,
  );
  await startRun(page, pipeline.pipelineId);

  await openAppPage(page, label);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  const list = page.url();
  // A list of text read as chips.
  await expect(rows.nth(0).getByTestId("value-chips")).toHaveText(/home\s*work/);

  // Chips of the tags in use, with counts (without case: home twice); several picked match any.
  const tags = page.getByTestId("filter-tags");
  await expect(tags.locator('[data-value="home"]')).toContainText("2");
  await tags.locator('[data-value="home"]').click();
  await expect(rows).toHaveCount(2);
  await expect(page).toHaveURL(/f\.tags=home/);
  await tags.locator('[data-value="work"]').click();
  await expect(rows).toHaveCount(2);
  await tags.locator('[data-value="home"]').click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Alpha");
  await tags.getByRole("button", { name: "All" }).click();
  await expect(rows).toHaveCount(3);

  // The calendar opens on the latest day marked; a day picks it, again clears it.
  const calendar = page.getByTestId("filter-due");
  await expect(calendar.getByTestId("calendar-month")).toHaveText("November 2026");
  await expect(calendar.locator('[data-day="2026-11-10"]')).toHaveAttribute("data-count", "1");
  await calendar.locator('[data-day="2026-11-20"]').click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Beta");
  await expect(page).toHaveURL(/f\.due=2026-11-20/);
  // Facets: the tags' counts are of what the day leaves (Beta's, spelled as it has it).
  await expect(tags.locator('[data-value="Home"]')).toContainText("1");
  await expect(tags.locator('[data-value="work"]')).toHaveCount(0);
  await calendar.locator('[data-day="2026-11-20"]').click();
  await expect(rows).toHaveCount(3);
  await calendar.getByRole("button", { name: "Previous month" }).click();
  await expect(calendar.getByTestId("calendar-month")).toHaveText("October 2026");
  await expect(calendar.locator('[data-day="2026-10-05"]')).toHaveAttribute("data-count", "1");

  // Buttons of an enum's values.
  await page.getByTestId("filter-kind").getByRole("button", { name: "note" }).click();
  await expect(rows).toHaveCount(2);

  // A link opens the list filtered, searched, its controls showing it.
  await page.goto(`${list}?f.tags=work`);
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Alpha");
  await expect(tags.locator('[data-value="work"]')).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${list}?q=gam`);
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Gamma");
  await expect(page.getByLabel("Search")).toHaveValue("gam");
  // Back: the list as it was before.
  await page.goBack();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Alpha");
  await expect(page.getByLabel("Search")).toHaveValue("");
});

// M65-I3 (tags typed and saved), M65-T8: tags typed one per line, cleaned on save; a list grouped by them, a task
// under each of its tags, one without under "No tag".
test("tags typed on the form are saved as a list; the list groups a task under each of its tags", async ({ page }) => {
  const name = unique("Chores");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  task:
    key: id
    titleField: title
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      tag: { type: list, of: text, control: chips }
pages:
  - list: task
    add: true
    columns: [title, tag]
    group: { by: tag }
    sort: title
  - form: task
    fields: [title, tag]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const add = async (title: string, tags: string) => {
    await page.goto(`/a/${appId}/task`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await form.getByLabel("Title").fill(title);
    await form.getByLabel("Tag").fill(tags);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
  };
  await add("Buy milk", "errands\n Home \n\nhome");
  await expect(page.getByTestId("entity-fields")).toContainText(/errands.*Home/);
  await add("Call the plumber", "home");
  await add("Read", "");

  await page.goto(`/a/${appId}/task`);
  const groups = page.getByTestId("entity-group");
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(0)).toHaveText(/errands\s*1/);
  await expect(groups.nth(1)).toHaveText(/Home\s*2/);
  await expect(groups.nth(2)).toHaveText(/No tag\s*1/);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0).getByTestId("value-chips")).toHaveText(/errands\s*Home/);
});

// M76-T2: a field is read by its control wherever it is shown: the list, the view page, a related list.
test("a list of text with chips or with values reads as chips on the list, the view and a related list", async ({ page }) => {
  const name = unique("Crew");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  project:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text }
  task:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text }
      project: { type: ref, to: project }
      tag: { type: list, of: text, control: chips }
      skills: { type: list, of: text, values: [go, sql, rust] }
      notes: { type: list, of: text }
pages:
  - list: task
    columns: [title, tag, skills, notes]
  - view: project
    related:
      - { type: task, by: project, columns: [title, tag, skills] }
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Crew reader")}
app: ${acronymOf(name)}
steps:
  - id: projects
    type: data.save
    with:
      type: project
      items:
        - { id: p1, title: Roof }
  - id: tasks
    type: data.save
    with:
      type: task
      items:
        - { id: t1, title: Tiles, project: p1, tag: [home, urgent], skills: [go, sql], notes: [one, two] }
`,
  );
  await startRun(page, pipeline.pipelineId);

  await page.goto(`/a/${appId}/task`);
  const row = page.getByTestId("entity-row").first();
  await expect(row.getByTestId("value-chips")).toHaveCount(2);
  await expect(row.getByTestId("value-chips").nth(0)).toHaveText(/home\s*urgent/);
  await expect(row.getByTestId("value-chips").nth(1)).toHaveText(/go\s*sql/);
  // A list of text without a control: joined by commas.
  await expect(row).toContainText("one, two");

  await page.goto(`/a/${appId}/task/t1`);
  const fields = page.getByTestId("entity-fields");
  await expect(fields.getByTestId("value-chips")).toHaveCount(2);
  await expect(fields).toContainText("one, two");

  await page.goto(`/a/${appId}/project/p1`);
  const related = page.getByTestId("related-task").getByTestId("related-row");
  await expect(related).toHaveCount(1);
  await expect(related.getByTestId("value-chips")).toHaveCount(2);
  await expect(related.getByTestId("value-chips").nth(1)).toHaveText(/go\s*sql/);
});
