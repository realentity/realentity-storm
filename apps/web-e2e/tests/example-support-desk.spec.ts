import { expect, test } from "@playwright/test";
import { installExample, openProposal, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M85-T1: Support desk through the UI: installed from the gallery, an email account its support address (src/test-mail.ts:
// Hana's question, Ivan's problem, a newsletter and a no-reply notice; one answer sent four days ago that Jon never
// replied to). Check now: the two requests kept as tickets with their kind, a reply drafted for each; Hana's approved
// (waiting on her), Ivan's unticked (new, to answer himself). Check now again: Hana's answer opens her ticket again, its
// reply approved. Check in: Jon's unanswered answer gets one check-in, once.
test("Support desk: requests kept as tickets, replies approved or kept to answer; an answer reopens one; one check-in", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "support", async () => {
    const appId = await installExample(page, "support-desk");
    const [support, checkIn] = await Promise.all(["Support", "Check in"].map((name) => pipelineIdOf(page, appId, name)));
    // The run's replies approved: two or more as one batch (one unticked, if asked), a single one on its own page.
    const approve = async (run: string, pipeline: string, count: number, untick?: number) => {
      await waitForRun(page, run, "WAITING_FOR_USER");
      if (count === 1) {
        await openProposal(page, pipeline, "send", 1);
        await page.getByTestId("act").click();
        await page.getByTestId("act-confirm").click();
        await expect(page.getByTestId("decision")).toContainText("Approved");
      } else {
        await page.goto("/inbox");
        const batch = page.getByTestId("batch").filter({ hasText: "send" });
        await expect(batch.getByTestId("batch-item")).toHaveCount(count, { timeout: 20_000 });
        if (untick) await batch.getByLabel(`Approve #${untick}`).uncheck();
        for (const tick of await batch.getByTestId("batch-from-data-tick").all()) await tick.check();
        await batch.getByTestId("batch-approve").click();
      }
      const done = await waitForRun(page, run, "DONE");
      return done.steps.filter((s) => s.stepKey === "send" && s.status === "DONE").map((s) => (s.input as { to: string; subject: string }).to);
    };
    const checkNow = async () => {
      await page.goto(`/a/${appId}/ticket`);
      await page.getByRole("button", { name: "Check now" }).click();
      await page.goto(`/pipelines/${support}`);
      await expect(page.getByTestId("runs").getByRole("link").first()).toBeVisible();
      return (await page.getByTestId("runs").getByRole("link").first().getAttribute("href"))!.split("/").pop()!;
    };

    // The two requests, not the newsletter or the notice: Hana's reply sent, Ivan's left to answer.
    expect(await approve(await checkNow(), "Support", 2, 2)).toEqual(["hana@customer.example"]);
    await page.goto(`/a/${appId}/ticket`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveCount(2);
    const hana = rows.filter({ hasText: "Hana Berg" });
    const ivan = rows.filter({ hasText: "Ivan Kos" });
    await expect(hana.getByRole("cell", { name: "Waiting", exact: true })).toHaveCount(1);
    await expect(hana).toContainText("question");
    await expect(ivan.getByRole("cell", { name: "New", exact: true })).toHaveCount(1);
    await expect(ivan).toContainText("problem");

    // Her answer: the ticket new again, then waiting once its reply goes; two replies now.
    expect(await approve(await checkNow(), "Support", 1)).toEqual(["hana@customer.example"]);
    await page.goto(`/a/${appId}/ticket`);
    await expect(rows).toHaveCount(2);
    await expect(hana.getByRole("cell", { name: "Waiting", exact: true })).toHaveCount(1);
    await hana.getByRole("link", { name: "Exporting my data" }).click();
    const fields = page.getByTestId("entity-fields");
    await expect(fields).toContainText("can it be a spreadsheet?");
    await expect(fields).toContainText("2");

    // Jon's answer, four days without a reply: one check-in, approved; his thread now a ticket. Not asked again.
    expect(await approve(await runNow(page, checkIn), "Check in", 1)).toEqual(["jon@customer.example"]);
    await page.goto(`/a/${appId}/ticket`);
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "Password reset" }).getByRole("cell", { name: "Waiting", exact: true })).toHaveCount(1);
    const again = await waitForRun(page, await runNow(page, checkIn), "DONE");
    expect(again.steps.find((s) => s.stepKey === "due")!.output).toMatchObject({ items: [] });
  });
});
