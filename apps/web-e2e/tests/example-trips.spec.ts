import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

const DAY = 86_400_000;
const date = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

// M73-T6: Trips through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: a flight
// and a hotel booked, an offer; next read, the hotel cancelled), a trip added on its page, its briefing scheduled;
// Bookings run: both matched to the trip, in the calendar once approved, their reminders scheduled; run again: the
// hotel cancelled and its reminder with it; a packing list from the trip's button.
test("Trips: bookings read from email and matched to the trip, in the calendar once approved, reminded; a cancellation; a packing list", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withMailbox(page, "trips", async () => {
    const appId = await installExample(page, "trips");
    const ids = Object.fromEntries(
      await Promise.all(
        ["Bookings", "Booking reminders", "Booking reminder", "Countdown", "Briefing"].map(async (name) => [
          name,
          await pipelineIdOf(page, appId, name),
        ]),
      ),
    ) as Record<string, string>;
    const starts = page.getByTestId("scheduled-starts").locator(".list-group-item");
    try {
      for (const name of ["Booking reminders", "Countdown"]) await enablePipeline(page, ids[name]);

      // A trip added: its briefing scheduled three days before it starts.
      await page.goto(`/a/${appId}/trip`);
      await page.getByTestId("add-entity").click();
      const add = page.getByTestId("add-form");
      await add.getByLabel("Name", { exact: true }).fill("Lisbon in spring");
      await add.getByLabel("Destination", { exact: true }).fill("Lisbon");
      await add.getByLabel("Start", { exact: true }).fill(date(10));
      await add.getByLabel("End", { exact: true }).fill(date(14));
      await add.getByLabel("Notes", { exact: true }).fill("A wedding on Saturday");
      await add.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "Lisbon in spring" })).toBeVisible();
      const trip = page.url();
      await page.goto(`/pipelines/${ids.Briefing}`);
      await expect(starts.filter({ hasText: "pending" })).toHaveCount(1, { timeout: 20_000 });
      await expect(starts.filter({ hasText: "pending" })).toContainText("trip:Lisbon in spring");

      // The bookings read and matched to the trip; both in the calendar once approved, the offer left out.
      const first = await runNow(page, ids.Bookings);
      await waitForRun(page, first, "WAITING_FOR_USER");
      await page.goto("/inbox");
      const batch = page.getByTestId("batch").filter({ hasText: "event" });
      await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
      await batch.getByTestId("batch-approve").click();
      const booked = await waitForRun(page, first, "DONE");
      const events = booked.steps.filter((s) => s.stepKey === "event" && s.status === "DONE").map((s) => s.input as Record<string, string>);
      // The times the emails gave, in the server's time zone.
      const at = (time: string) => new Date(`${date(10)}T${time}`).toISOString();
      expect(events.map((e) => `${e.title} ${e.start}`).sort()).toEqual([
        `Flight SOF → LIS ${at("07:30")}`,
        `Hotel Avenida ${at("15:00")}`,
      ]);
      await page.goto(`/a/${appId}/booking`);
      const rows = page.getByTestId("entity-row");
      await expect(rows).toHaveCount(2);
      await expect(page.getByText("Lisbon in spring").first()).toBeVisible();
      await expect(page.getByText("600.50 EUR")).toBeVisible();
      await rows.filter({ hasText: "Flight SOF → LIS" }).getByRole("link", { name: "Flight SOF → LIS" }).click();
      await expect(page.getByTestId("entity-fields").first()).toContainText("ABC123");
      await expect(page.getByTestId("entity-fields").first()).toContainText("Sofia → Lisbon");

      // Each booking's reminder, the day before it starts.
      await page.goto(`/pipelines/${ids["Booking reminder"]}`);
      await expect(starts.filter({ hasText: "pending" })).toHaveCount(2, { timeout: 20_000 });
      await expect(starts.filter({ hasText: "booking:HA-778" })).toContainText("pending");

      // The hotel cancelled: its Booking cancelled, its reminder too.
      await waitForRun(page, await runNow(page, ids.Bookings), "DONE");
      await page.goto(`/a/${appId}/booking`);
      await expect(rows.filter({ hasText: "Hotel Avenida" }).getByRole("cell", { name: "Cancelled", exact: true })).toHaveCount(1);
      await page.goto(`/pipelines/${ids["Booking reminder"]}`);
      await expect(starts.filter({ hasText: "booking:HA-778" })).toContainText("cancelled", { timeout: 20_000 });
      await expect(starts.filter({ hasText: "booking:ABC123" })).toContainText("pending");

      // A packing list from the trip's button.
      await page.goto(trip);
      await page.getByRole("button", { name: "Packing list" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Packing list" }).click();
      await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
      const packed = await waitForRun(page, page.url().split("/").pop()!, "DONE");
      const told = packed.steps.find((s) => s.stepKey === "tell")!.input as { text: string };
      expect(told.text).toMatch(/^Packing list: Lisbon in spring\n\n.+/);
    } finally {
      for (const name of ["Booking reminders", "Countdown"])
        await page.request.patch(`/api/pipelines/${ids[name]}`, { data: { enabled: false } });
    }
  });
});
