import { readAppPackage, readAppSource } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";

const catalog = defaultCatalog();
const compiler = new PipelineCompiler(catalog);

/** Each pipeline of an example App, compiled against it: its picks (gate.review) and the side effects that wait at a gate. */
function gatesOf(id: string): Record<string, { review: string[]; act: string[] }> {
  const documents = readAppPackage(exampleFiles()[id]).documents;
  const app = readAppSource(documents[0].source);
  const gates: Record<string, { review: string[]; act: string[] }> = {};
  for (const document of documents.slice(1)) {
    const result = compiler.compileText(document.source, { app });
    if (!result.ok) throw new Error(`${id} / ${document.key}: ${result.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);
    const steps = result.definition.steps;
    const effects = steps.filter((s) => catalog.get(s.type)?.sideEffect).map((s) => s.id);
    const acted = steps.filter((s) => s.type === "gate.act").map((s) => s.with.for as string);
    expect(acted).toEqual(effects);
    gates[String(document.key)] = { review: steps.filter((s) => s.type === "gate.review").map((s) => s.id), act: acted };
  }
  return gates;
}

const none = { review: [], act: [] };

// M58-I1: the Apps M58 added or changed: each compiles against its App, every side effect waits at its gate, and the
// picks are where they should be. A gate lost or moved shows here.
describe("M58's example Apps: their gates", () => {
  it("Papers", () => {
    expect(gatesOf("papers")).toEqual({
      "read_paper": none,
      "warranty_in_calendar": { review: [], act: ["event"] },
      "paper_from_telegram": none,
      "warranty_claim": { review: [], act: ["send"] },
      "contract_cancel": { review: [], act: ["send"] },
      "contract_watch": none,
      "contract_reminder": none,
      "expense_report": { review: ["pick"], act: ["send"] },
    });
  });

  it("Server ops", () => {
    expect(gatesOf("server-ops")).toEqual({
      "check_monitors": none,
      "monitor_alerts": none,
      "database_check": none,
      "database_down": none,
      "incident_issue": { review: [], act: ["issue"] },
      "ops_week": none,
      "fix_offer": { review: [], act: ["fix"] },
      fix: { review: [], act: ["fix"] },
    });
  });

  it("Follow-ups, Meetings and Quotes", () => {
    expect(gatesOf("follow-ups")).toEqual({ follow_ups: { review: [], act: ["send"] }, snooze: none, wake: none });
    expect(gatesOf("meetings")).toEqual({ meetings: { review: [], act: ["send", "event"] }, "meeting_nudge": { review: [], act: ["send"] } });
    expect(gatesOf("quotes")).toEqual({
      "quote_ask": { review: [], act: ["send"] },
      "quote_read": none,
      "quote_accept": { review: [], act: ["accept", "decline"] },
    });
  });

  it("Hiring and Tenders: a shortlist picked first", () => {
    expect(gatesOf("hiring")).toEqual({
      applications: { review: ["shortlist"], act: ["invite", "decline"] },
      // M59-T5c: a new Candidate's Invite button, a new Tender's Apply: one item, its own gate.
      "invite_candidate": { review: [], act: ["invite"] },
    });
    expect(gatesOf("tenders")).toEqual({ tenders: { review: ["shortlist"], act: ["apply"] }, "apply_tender": { review: [], act: ["apply"] } });
  });

  it("Announcements and Newsletter", () => {
    // M59-T8: and its Bluesky post, its own gate.
    expect(gatesOf("announcements")).toEqual({ announce: { review: [], act: ["post", "skeetPost"] } });
    expect(gatesOf("newsletter")).toEqual({ "collect_links": none, "newsletter_issue": { review: ["pick"], act: ["send"] } });
  });
});
