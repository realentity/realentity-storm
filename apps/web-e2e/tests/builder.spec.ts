import { createPrismaConnection } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { acronymFromTitle, type PipelineSummaryView } from "@realentity/storm-shared";
import { createPipeline, REPLIES, startRun, unique } from "./support";

// M7-E1 (the builder's model is a stand-in, src/test-builder.ts)
test('"Also include Plovdiv" in the pipeline chat → diff shown → confirm → the next version is saved', async ({ page }) => {
  const pipeline = await createPipeline(page, REPLIES(unique("Builder e2e")));
  await page.goto(`/pipelines/${pipeline.pipelineId}`);

  const chat = page.getByTestId("pipeline-chat");
  await chat.getByTestId("builder-input").fill("Also include Plovdiv");
  await chat.getByTestId("builder-send").click();

  const proposal = chat.getByTestId("builder-proposal");
  await expect(proposal).toContainText("Also search in Plovdiv");
  await expect(proposal).toContainText("Changes against v1");
  await expect(proposal).toContainText("dotnet Plovdiv");
  await expect(chat.getByTestId("builder-answer").last()).toContainText("The search now includes it.");

  await proposal.getByTestId("builder-save").click();
  await expect(proposal).toContainText("saved as v2");
  await expect(page.getByTestId("versions")).toContainText("v2");
  await expect(page.getByTestId("versions")).toContainText("query");
});

// M72-T6
test("a change beyond the plan is shown as not in it, beside where the plan says it changes; it can still be saved", async ({ page }) => {
  const pipeline = await createPipeline(page, REPLIES(unique("Held to its plan")));
  await page.goto(`/pipelines/${pipeline.pipelineId}`);
  const chat = page.getByTestId("pipeline-chat");
  await chat.getByTestId("builder-input").fill("Also include Plovdiv, as planned");
  await chat.getByTestId("builder-send").click();

  // It went back to the builder once: only its second answer is shown.
  await expect(chat.getByTestId("builder-answer")).toHaveCount(1);
  await expect(chat.getByTestId("builder-answer")).toContainText("The search now includes it. I described it too.");
  await expect(chat.getByTestId("plan-touches").first()).toContainText("steps.search.with.query");
  const proposal = chat.getByTestId("builder-proposal");
  const beyond = proposal.getByTestId("beyond-plan");
  await expect(beyond).toContainText("Also changed, not in the plan");
  await expect(beyond.getByRole("listitem")).toHaveText([/: description added$/]);
  await proposal.getByTestId("builder-save").click();
  await expect(proposal).toContainText("saved as v2");
});

// M38-E3: the builder beside the cards: it sees what is open, its proposal goes onto the cards marked, saved from there
test("a proposal from the editor's chat goes onto the cards with its changes marked, and is saved from the editor", async ({ page }) => {
  const pipeline = await createPipeline(page, REPLIES(unique("Editor chat")));
  await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);

  // A change on the cards, not saved: the builder must keep it.
  const description = page.getByLabel("The pipeline's description");
  await description.fill("Replies to recruiters");
  await description.press("Enter");
  // What the user is on goes with the message.
  await page.locator('[data-testid="step-card"][data-step="search"]').getByTestId("input-query").focus();
  const chat = page.getByTestId("editor-chat");
  await expect(chat.getByTestId("editor-chat-context")).toContainText("step search, input query");

  await chat.getByTestId("builder-input").fill("Also include Plovdiv");
  await chat.getByTestId("builder-send").click();
  await expect(chat.getByTestId("builder-proposal")).toContainText("Also search in Plovdiv");
  await chat.getByTestId("builder-use").click();

  const search = page.locator('[data-testid="step-card"][data-step="search"]');
  await expect(search).toHaveAttribute("data-marked", "true");
  await expect(search.getByTestId("builder-mark")).toBeVisible();
  await expect(page.locator('[data-testid="step-card"][data-step="reply"]')).not.toHaveAttribute("data-marked", "true");
  await expect(page.getByTestId("builder-marks")).toContainText("search changed");
  await expect(search.getByTestId("input-query")).toHaveValue("dotnet Plovdiv");
  await expect(description).toHaveValue("Replies to recruiters");

  // Undo takes it back; used again, it is saved from the editor.
  await page.getByTestId("pipeline-undo").click();
  await expect(search.getByTestId("input-query")).toHaveValue("dotnet");
  await expect(page.getByTestId("builder-marks")).toHaveCount(0);
  await chat.getByTestId("builder-use").click();
  await page.getByTestId("save").click();
  await expect(page).toHaveURL(new RegExp(`/pipelines/${pipeline.pipelineId}$`));
  await expect(page.getByTestId("versions")).toContainText("v2");
  const saved = (await (await page.request.get(`/api/pipelines/${pipeline.pipelineId}`)).json()) as {
    current: { definition: { description?: string; steps: { id: string; with: { query?: string } }[] } };
  };
  expect(saved.current.definition.description).toBe("Replies to recruiters");
  expect(saved.current.definition.steps[0].with.query).toBe("dotnet Plovdiv");
});

// M70-T2: a new idea is said back as its plan, shown in the chat, before anything is proposed; M72-T3: the plan beside
// the chat, changed by what the user says
test("a new idea in the chat: the builder says back what it will make, as its plan, and proposes nothing yet; the plan beside the chat changes with what I say", async ({ page }) => {
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill("A new idea: tell me when a product I watch gets cheaper.");
  await page.getByTestId("builder-send").click();
  const plan = page.getByTestId("builder-plan");
  await expect(plan).toContainText("What I'll make");
  await expect(plan).toContainText("I'll propose it after your answer");
  await expect(plan.getByTestId("plan-app")).toContainText("The App: Prices");
  await expect(plan.getByTestId("plan-app")).toContainText("Product: a product you watch, by its page");
  await expect(plan.getByTestId("plan-pipelines")).toContainText("Watch (every day at 8:00): reads each product's price");
  await expect(plan.getByTestId("plan-setup")).toContainText("Telegram");
  await expect(plan.getByTestId("plan-cannot")).toContainText("buying for you");
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  await expect(page.getByTestId("builder-proposal")).toHaveCount(0);

  const beside = page.getByTestId("plan-beside");
  await expect(beside.getByTestId("plan-progress")).toHaveText("version 1, 0 of 2 built");
  await expect(beside.getByTestId("plan-part")).toHaveText([/App\s*Prices\s*planned/, /Pipeline\s*Watch\s*planned/]);

  // A change of mind is the plan stated again: beside the chat it is the current one.
  await page.getByTestId("builder-input").fill("Weekly, not daily.");
  await page.getByTestId("builder-send").click();
  await expect(plan.last()).toContainText("The plan, changed (version 2)");
  await expect(plan.last()).not.toContainText("I'll propose it after your answer");
  await expect(page.getByTestId("builder-answer").last()).toContainText("The plan says weekly now.");
  await expect(beside.getByTestId("plan-progress")).toHaveText("version 2, 0 of 2 built");
  await beside.getByTestId("plan-toggle").click();
  await expect(beside.getByTestId("plan-pipelines")).toContainText("Watch (every Monday at 8:00)");
  // M72-T8: what was decided, kept with the plan, as later messages are sent only the last ones.
  await expect(beside.getByTestId("plan-decisions")).toContainText("weekly, not daily: one message a week is enough");
});

// M72-T9: where a chat starts: a new App from the Apps page; a question about a run from its page, in a chat that only
// reads, beside the pipeline's other chats.
test("a new App is described from the Apps page; a question about a run is asked from its page and changes nothing", async ({ page }) => {
  await page.goto("/apps");
  await page.getByTestId("describe-app").click();
  await expect(page).toHaveURL(/\/builder$/);
  await expect(page.getByRole("heading", { name: "Describe what to build" })).toBeVisible();

  const pipeline = await createPipeline(page, REPLIES(unique("Asked about")));
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await page.getByTestId("ask-about-run").click();
  await expect(page).toHaveURL(new RegExp(`/pipelines/${pipeline.pipelineId}$`));
  const chat = page.getByTestId("pipeline-chat");
  await expect(chat.getByRole("heading", { name: "A question about its runs" })).toBeVisible();
  await expect(chat.getByTestId("builder-read-only")).toBeVisible();
  const input = chat.getByTestId("builder-input");
  await expect(input).toHaveValue(`About the run ${run.runId}: `);
  await expect(input).toBeFocused();

  // Asked to change something, it can't: nothing is proposed.
  await input.pressSequentially("also include Plovdiv");
  await chat.getByTestId("builder-send").click();
  await expect(chat.getByTestId("builder-answer")).toHaveCount(1);
  await expect(chat.getByTestId("builder-proposal")).toHaveCount(0);
  await expect(chat.getByTestId("builder-read-only")).toBeVisible();

  // A new chat changes it.
  await chat.getByTestId("chat-new").click();
  await expect(chat.getByRole("heading", { name: "Change it in chat" })).toBeVisible();
  await expect(chat.getByTestId("builder-read-only")).toHaveCount(0);
  await chat.getByTestId("builder-input").fill("Also include Plovdiv");
  await chat.getByTestId("builder-send").click();
  await expect(chat.getByTestId("builder-proposal")).toContainText("Also search in Plovdiv");
  await expect(chat.getByRole("combobox", { name: "Chat" }).getByRole("option")).toContainText([/^Also include Plovdiv/, /^Question: About the run/]);
});

// M72-T9: while it answers, how far it is: what it is doing and what it has spent of what one message may; gone once
// it has answered.
test("while the builder answers, the chat shows how far it is, and nothing of it once it has answered", async ({ page }) => {
  const pipeline = await createPipeline(page, REPLIES(unique("Slowly")));
  await page.goto(`/pipelines/${pipeline.pipelineId}`);
  const chat = page.getByTestId("pipeline-chat");
  await chat.getByTestId("builder-input").fill("Also include Plovdiv, slowly");
  await chat.getByTestId("builder-send").click();

  const progress = chat.getByTestId("builder-progress");
  await expect(progress.getByTestId("builder-progress-doing")).toHaveText("Starting…");
  await expect(progress.getByTestId("builder-progress-spent")).toHaveText(/^0 calls, \$0 of this message's \$\d+\.\d\d$/);
  await expect(chat.getByTestId("builder-proposal")).toContainText("Also search in Plovdiv");
  await expect(progress).toHaveCount(0);
});

// M72-T9: an answer as Markdown, never running what is in it; the steps it took folded under it.
test("an answer is shown as Markdown, its HTML as text and a script link dropped; the steps it took are folded under it", async ({ page }) => {
  const name = unique("Steps");
  const pipeline = await createPipeline(page, REPLIES(name));
  await page.goto(`/pipelines/${pipeline.pipelineId}`);
  const chat = page.getByTestId("pipeline-chat");
  await chat.getByTestId("builder-input").fill("Also include Plovdiv");
  await chat.getByTestId("builder-send").click();
  await expect(chat.getByTestId("builder-proposal")).toContainText("Also search in Plovdiv");
  const steps = chat.getByTestId("builder-steps");
  await expect(steps.locator("summary")).toHaveText("1 step");
  await expect(steps.getByTestId("builder-step")).toBeHidden();
  await steps.locator("summary").click();
  // M74-T7b: the part it changed, by its acronym, as it named it.
  await expect(steps.getByTestId("builder-step")).toHaveText([`Changed: ${acronymFromTitle(name)}`]);

  await chat.getByTestId("builder-input").fill("Say what it does, in Markdown");
  await chat.getByTestId("builder-send").click();
  const answer = chat.getByTestId("builder-answer-text").last();
  await expect(answer.locator("strong")).toHaveText("two");
  await expect(answer.locator("ol > li")).toHaveText(["reads the INBOX", "replies to recruiters"]);
  await expect(answer.locator("code")).toHaveText("INBOX");
  await expect(answer.locator("table td").first()).toHaveText("fetch");
  const docs = answer.getByRole("link", { name: "the docs" });
  await expect(docs).toHaveAttribute("href", "https://example.com/docs");
  await expect(docs).toHaveAttribute("target", "_blank");
  await expect(answer.locator('[href^="javascript"]')).toHaveCount(0);
  await expect(answer.locator("#raw")).toHaveCount(0);
  await expect(answer).toContainText('<b id="raw">raw</b>');
  await expect(chat.getByTestId("builder-steps")).toHaveCount(1);
});

// M77-T3b: every pipeline is in an App: one proposed alone, of no App, is saved in a small App of its own, named after it
test("a new pipeline the builder proposes alone is saved in a small App of its own", async ({ page }) => {
  const name = unique("Lone thanks");
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill(`A lone pipeline as ${name}: thank the recruiters who write to me.`);
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  await page.getByTestId("builder-input").fill("Agreed: build it alone.");
  await page.getByTestId("builder-send").click();

  const proposal = page.getByTestId("builder-proposal");
  await expect(proposal.getByTestId("builder-new-app")).toContainText("Saved in a new App of its own");
  await proposal.getByTestId("builder-save").click();
  await expect(proposal).toContainText("saved as v1");
  await expect(proposal.getByTestId("builder-new-app")).toHaveCount(0);

  const pipelines = (await (await page.request.get("/api/pipelines")).json()) as PipelineSummaryView[];
  const saved = pipelines.find((p) => p.acronym === acronymFromTitle(name));
  expect(saved?.app).toMatchObject({ name, acronym: acronymFromTitle(name) });

  // One that names its App is saved there: nothing says otherwise.
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill(`A lone pipeline as ${unique("Second thanks")}: thank them again.`);
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  await page.getByTestId("builder-input").fill(`Agreed: build it in ${acronymFromTitle(name)}.`);
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-proposal").getByTestId("builder-save")).toBeVisible();
  await expect(page.getByTestId("builder-new-app")).toHaveCount(0);
});

// M73-T5: a change the nightly reflection suggested, from the Rules page to the pipeline's chat (none yet), turned into
// a change there
test("a suggestion from the reflection: Change in chat on Rules, above a pipeline's first chat, turned into a change; saved, it is gone", async ({ page }) => {
  const name = unique("Suggested");
  const pipeline = await createPipeline(page, REPLIES(name));
  const db = createPrismaConnection();
  try {
    const { userId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: pipeline.pipelineId } });
    await db.client.pipelineSuggestion.create({
      data: {
        userId,
        pipelineId: pipeline.pipelineId,
        text: "Also include Varna in the search",
        rationale: "Three of the last four replies you approved were for offers there.",
        source: "reflection:e2e",
      },
    });
  } finally {
    await db.close();
  }

  await page.goto("/rules");
  const listed = page.getByTestId("pipeline-suggestions").locator(".list-group-item", { hasText: name });
  await expect(listed).toContainText("Also include Varna in the search");
  await listed.getByRole("link", { name: "Change in chat" }).click();
  await expect(page).toHaveURL(new RegExp(`/pipelines/${pipeline.pipelineId}$`));
  const chat = page.getByTestId("pipeline-chat");
  const suggestions = chat.getByTestId("builder-suggestions");
  await expect(suggestions).toContainText("Suggested by reflection");
  await expect(suggestions).toContainText("Also include Varna in the search");
  await expect(suggestions).toContainText("Three of the last four replies you approved were for offers there.");
  await suggestions.getByRole("button", { name: "Turn into a change" }).click();

  const proposal = chat.getByTestId("builder-proposal");
  await expect(proposal).toContainText("dotnet Varna");
  await proposal.getByTestId("builder-save").click();
  await expect(proposal).toContainText("saved as v2");
  await page.reload();
  await expect(page.getByTestId("pipeline-chat")).toBeVisible();
  await expect(page.getByTestId("builder-suggestions")).toHaveCount(0);
  await page.goto("/rules");
  await expect(page.getByRole("heading", { name: "Rules" })).toBeVisible();
  await expect(page.getByTestId("pipeline-suggestions").locator(".list-group-item", { hasText: name })).toHaveCount(0);
});
