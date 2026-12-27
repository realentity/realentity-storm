import { mailWho } from "./mail-connector";

// M75-T4: who reads mail carries the step's report of each request, whichever account it names
describe("mailWho (M75-T4)", () => {
  const requested = () => Promise.resolve();
  const id = "6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c";
  it("carries the step's requested, with the account by id, by slot or the default", () => {
    const context = { userId: "u", emailAccounts: { work: id }, requested };
    expect(mailWho(context)).toEqual({ userId: "u", requested });
    expect(mailWho(context, id)).toEqual({ userId: "u", account: id, requested });
    expect(mailWho(context, "work")).toEqual({ userId: "u", account: id, requested });
    expect(mailWho(context, "other")).toEqual({ userId: "u", account: null, requested });
    expect(mailWho({ userId: "u" }, "work")).toEqual({ userId: "u", account: null });
  });
});
