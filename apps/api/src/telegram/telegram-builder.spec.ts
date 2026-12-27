import { BuilderPlanSchema } from "@realentity/storm-shared";
import { planText } from "./telegram-builder";

// M70-T2, M72-T3: on Telegram the plan is lines, as the Builder page's card says it
describe("planText", () => {
  it("says the App and its types, each pipeline, what I set up and what Storm can't do", () => {
    const plan = BuilderPlanSchema.parse({
      summary: "Keeps my bills from email.",
      app: { acronym: "bills", title: "Bills", types: [{ acronym: "bill", title: "Bill", about: "one bill, by its sender and reference; due, then paid", fields: ["amount", "due date"] }, { acronym: "note", title: "Note", about: "mine", fields: [] }] },
      pipelines: [{ acronym: "read_bills", title: "Read bills", trigger: "every day at 8:00", does: "reads my email and saves the bills" }],
      setup: ["an email account", "Telegram"],
      cannot: ["pay a bill"],
    });
    expect(planText(plan).split("\n")).toEqual([
      "What I'll make: Keeps my bills from email.",
      "App: Bills",
      "• Bill: one bill, by its sender and reference; due, then paid (amount, due date)",
      "• Note: mine",
      "Pipeline Read bills, every day at 8:00: reads my email and saves the bills",
      "You set up: an email account; Telegram",
      "Storm can't: pay a bill",
    ]);
  });

  it("a later version: says it changed, and for a change what changes and what stays", () => {
    const plan = BuilderPlanSchema.parse({
      summary: "Bills get their VAT.",
      app: { acronym: "bills", title: "Bills", types: [], pages: ["a list of Bills by due date"] },
      pipelines: [],
      changes: ["add vat (money) to Bill; Read bills fills it"],
      keeps: ["everything else"],
    });
    expect(planText(plan, 2).split("\n")).toEqual([
      "The plan, changed (version 2): Bills get their VAT.",
      "App: Bills",
      "Pages: a list of Bills by due date",
      "Changes: add vat (money) to Bill; Read bills fills it",
      "Stays as it is: everything else",
    ]);
  });
});
