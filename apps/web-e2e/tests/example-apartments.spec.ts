import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, openGate, pipelineIdOf, waitForRun, withMailbox } from "./support";
import { testDay } from "@realentity/storm-testing";

const date = testDay;

// M73-T6: Apartments through the UI: installed from the gallery, what I look for and an Agent added on their pages;
// Check now reading the site (its recipe is a stand-in, src/test-steps.ts: a match, a maybe, one that doesn't fit),
// each marked and kept; one made a favorite, its agent set on its form, a viewing asked for once approved; its viewing
// time set, in the calendar once approved; the favorites compared; Check now again: its price drop told.
test("Apartments: listings marked against what I look for; a favorite's viewing asked for and booked; compared; a price drop told", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withMailbox(page, "flats", async () => {
    const appId = await installExample(page, "apartments");
    const ids = Object.fromEntries(
      await Promise.all(["Listings", "Ask for a viewing", "Viewing"].map(async (name) => [name, await pipelineIdOf(page, appId, name)])),
    ) as Record<string, string>;
    const pressed = async (button: string, confirm = false) => {
      await page.getByRole("button", { name: button }).click();
      if (confirm) await page.getByRole("dialog").getByRole("button", { name: button }).click();
      await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
      return page.url().split("/").pop()!;
    };
    const act = async () => {
      await page.getByTestId("act").click();
      await page.getByTestId("act-confirm").click();
      await expect(page.getByTestId("decision")).toContainText("Approved");
    };
    try {
      for (const name of ["Ask for a viewing", "Viewing"]) await enablePipeline(page, ids[name]);
      await page.goto(`/a/${appId}/search`);
      await page.getByTestId("add-entity").click();
      let form = page.getByTestId("add-form");
      await form.getByLabel("Name", { exact: true }).fill("Two rooms in the center");
      await form.getByLabel("Areas", { exact: true }).fill("Center");
      await form.getByLabel("Rooms", { exact: true }).fill("2");
      await form.getByLabel("Must have", { exact: true }).fill("A balcony");
      await form.getByLabel("Looking", { exact: true }).selectOption("true");
      await form.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "Two rooms in the center" })).toBeVisible();
      await page.goto(`/a/${appId}/agent`);
      await page.getByTestId("add-entity").click();
      form = page.getByTestId("add-form");
      await form.getByLabel("Name", { exact: true }).fill("Mia Hart");
      await form.getByLabel("Email", { exact: true }).fill("mia@cityhomes.example");
      await form.getByLabel("Agency", { exact: true }).fill("City Homes");
      await form.getByLabel("Notes", { exact: true }).fill("Weekdays after 17:00");
      await form.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "Mia Hart" })).toBeVisible();

      // Check now: three listings marked; the match told, the one that doesn't fit rejected.
      await page.goto(`/a/${appId}/listing`);
      const found = await waitForRun(page, await pressed("Check now"), "DONE");
      const told = found.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
      expect(told).toEqual([
        expect.stringMatching(/^New: Two rooms by the park, 1200 EUR, Center\.\n.+\nhttps:\/\/listings\.example\/rent\/1$/),
      ]);
      await page.goto(`/a/${appId}/listing`);
      const rows = page.getByTestId("entity-row");
      await expect(rows).toHaveCount(3);
      const park = rows.filter({ hasText: "Two rooms by the park" });
      await expect(park).toContainText("1200.00 EUR");
      await expect(park.getByRole("cell", { name: "match", exact: true })).toHaveCount(1);
      await expect(rows.filter({ hasText: "Studio on Main Street" }).getByRole("cell", { name: "maybe", exact: true })).toHaveCount(1);
      await expect(rows.filter({ hasText: "Loft by the river" }).getByRole("cell", { name: "Rejected", exact: true })).toHaveCount(1);

      // A favorite, its agent set on its form: the request for a viewing sent to the agent once approved.
      await park.getByRole("button", { name: "Favorite", exact: true }).click();
      await expect(park.getByRole("cell", { name: "Favorite", exact: true })).toHaveCount(1);
      await park.getByRole("link", { name: "Two rooms by the park" }).click();
      const listing = page.url();
      await page.getByTestId("entity-form").getByLabel("Agent", { exact: true }).selectOption({ label: "Mia Hart" });
      await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
      await expect(page.getByTestId("entity-form").getByLabel("Agent", { exact: true }).locator("option:checked")).toHaveText("Mia Hart");
      const asking = await pressed("Ask for a viewing", true);
      await waitForRun(page, asking, "WAITING_FOR_USER");
      await openGate(page, "Ask for a viewing", "send");
      await expect(page.getByTestId("payload")).toContainText("mia@cityhomes.example");
      await expect(page.getByTestId("payload")).toContainText("Viewing: Two rooms by the park");
      await act();
      await waitForRun(page, asking, "DONE");
      await page.goto(listing);
      await expect(page.getByTestId("entity-stage")).toContainText("Contacted", { timeout: 20_000 });

      // Its viewing time set: in the calendar once approved, the listing moved to viewing.
      await page
        .getByTestId("entity-form")
        .getByLabel("Viewing", { exact: true })
        .fill(`${date(3)}T18:00`);
      await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
      await openGate(page, "Viewing", "event");
      await expect(page.getByTestId("payload")).toContainText("Viewing: Two rooms by the park");
      await act();
      await page.goto(listing);
      await expect(page.getByTestId("entity-stage")).toContainText("Viewing", { timeout: 20_000 });

      // The favorites compared, on the list's button.
      await page.goto(`/a/${appId}/listing`);
      const compared = await waitForRun(page, await pressed("Compare favorites"), "DONE");
      expect((compared.steps.find((s) => s.stepKey === "tell")!.input as { text: string }).text).toMatch(
        /^Your favorites, compared:\n\n.+/,
      );

      // Check now again: the favorite cheaper, told; its price history on its page.
      await page.goto(`/a/${appId}/listing`);
      const again = await waitForRun(page, await pressed("Check now"), "DONE");
      const cheaper = again.steps.filter((s) => s.stepKey === "cheaper").map((s) => (s.input as { text: string }).text);
      // Its last price as kept, its new one as the site writes it.
      expect(cheaper).toEqual(["Cheaper: Two rooms by the park, 1200 → 1 100 €\nhttps://listings.example/rent/1"]);
      expect(again.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE")).toHaveLength(0);
    } finally {
      for (const name of ["Ask for a viewing", "Viewing"])
        await page.request.patch(`/api/pipelines/${ids[name]}`, { data: { enabled: false } });
    }
  });
});
