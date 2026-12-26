import { exampleYaml } from "@realentity/storm-shared/example-files";
import { expect, test } from "@playwright/test";
import { acronymOf, createPipeline, startRun, unique, openAppPage } from "./support";

// M33-E1 (Bills): what the Bills page did, on the Bills App's list: months with their totals and what is unpaid,
// a badge on what is due soon, Mark paid on the row
test("the Bills App's list: months, totals, unpaid, due badges and paid on the row", async ({ page }) => {
  const name = unique("Bills");
  const label = `Bills ${name.split(" ")[1]}`;
  const source = exampleYaml("apps/bills.yaml")
    .replace("title: Bills\nacronym: bills\n", `title: ${name}\nacronym: ${acronymOf(name)}\n`)
    .replace("menu: { label: Bills, icon: receipt }", `menu: { label: "${label}", icon: receipt }`);
  const created = await page.request.post("/api/apps", { data: { source } });
  expect(created.status(), await created.text()).toBe(201);

  // Local dates, as the page counts days.
  const day = (offset: number) => {
    const d = new Date(Date.now() + offset * 86_400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const month = day(0).slice(0, 7);
  const bill = (key: string, issuer: string, amount: number, dueDate: string) =>
    `{ bill_key: "${key}", issuer: ${issuer}, issuer_key: ${issuer.toLowerCase()}.test, amount: ${amount}, currency: BGN, due_date: "${dueDate}", month: "${month}-01", from: "billing@x.test", subject: Bill, message_id: "<${key}>" }`;
  const reader = await createPipeline(
    page,
    `title: ${unique("Bill reader")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: bill
      items:
        - ${bill("a", "EVN", 84.2, day(-1))}
        - ${bill("b", "Water", 21.5, day(2))}
        - ${bill("c", "Rent", 900, day(20))}
`,
  );
  await startRun(page, reader.pipelineId);

  await openAppPage(page, label);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  const totals = page.getByTestId("group-total");
  await expect(totals.nth(0)).toHaveText("Amount: 1005.70 BGN");
  await expect(totals.nth(1)).toHaveText("Unpaid: 1005.70 BGN");
  await expect(rows.nth(0).getByTestId("due-badge")).toHaveText("overdue");
  await expect(rows.nth(1).getByTestId("due-badge")).toHaveText("in 2 d");
  await expect(rows.nth(2).getByTestId("due-badge")).toHaveCount(0);

  await rows.nth(0).getByTestId("row-move").filter({ hasText: "Paid" }).click();
  await expect(totals.nth(1)).toHaveText("Unpaid: 921.50 BGN");
  await expect(rows.nth(0).getByTestId("due-badge")).toHaveCount(0);
  await expect(rows.nth(0).getByTestId("row-move")).toHaveText("Due");
});
