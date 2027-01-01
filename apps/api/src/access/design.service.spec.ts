import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { type AuthenticatedAccess } from "../auth/public.decorator";
import { APP_RULES, Builder, PIPELINE_RULES, STORM_PARTS } from "../builder/builder";
import { type BundlesService } from "../bundles/bundles.service";
import { DesignService, FORMAT_PARTS } from "./design.service";

const catalog = defaultCatalog();
const design = new DesignService(catalog, {} as BundlesService);
const token = (over: Partial<AuthenticatedAccess> = {}): AuthenticatedAccess => ({
  accessTokenId: "t",
  userId: "u",
  name: "designer",
  prefix: "storm_abcd",
  expiresAt: null,
  design: true,
  grants: [],
  ...over,
});

// M82-U1: the guide and the builder's prompt are made of the same parts
describe("the guide", () => {
  it("is the builder's rules, as its prompt has them", () => {
    const prompt = (new Builder({ send: () => Promise.reject(new Error("no model")) }, new PipelineCompiler(catalog), catalog) as unknown as { system: string }).system;
    const guide = design.guide(token()).text;
    for (const part of [STORM_PARTS, PIPELINE_RULES, APP_RULES]) {
      expect(part.length).toBeGreaterThan(500);
      expect(prompt).toContain(part);
      expect(guide).toContain(part.trimEnd());
    }
    // Not the chat's own way of working: that is the builder's, not a file's.
    expect(guide).not.toContain("How to work:");
    expect(guide).not.toContain("state_plan");
  });
});

// M82-U2: every step and every part of the formats is there, from the code
describe("the steps and the formats", () => {
  it("lists every step of the catalog, and gives each whole", () => {
    const index = design.steps(token()).text;
    for (const step of catalog.list()) {
      expect(index).toContain(`- ${step.type}`);
      const { text, unknown } = design.readSteps(token(), [step.type]);
      expect(unknown).toEqual([]);
      expect(text).toContain(step.type);
    }
    expect(design.readSteps(token(), ["no.such", " data.save "]).unknown).toEqual(["no.such"]);
  });

  it("gives every part of the formats, each from its schema, and no part there isn't", () => {
    expect(design.formats(token()).parts.map((p) => p.part)).toEqual([...FORMAT_PARTS]);
    for (const part of FORMAT_PARTS) expect(design.format(token(), part).text.length).toBeGreaterThan(40);
    expect(design.format(token(), "app").text).toContain("types");
    expect(design.format(token(), "pipeline").text).toContain("steps");
    expect(design.format(token(), "trigger").text).toContain("manual");
    expect(design.format(token(), "app_file").text).toMatch(/^One YAML document/);
    expect(design.format(token(), "app_file").text).toContain("pipelines:");
    expect(() => design.format(token(), "nothing")).toThrow(/No format part nothing/);
  });

  it("gives the example Apps, one by its id", () => {
    const list = design.exampleList(token()).text;
    expect(list).toMatch(/^memos: /m);
    expect(design.example(token(), "memos").text).toContain("app:");
    expect(() => design.example(token(), "no-such-example")).toThrow(/No such example/);
  });
});

describe("the Design right", () => {
  it("is asked by every tool: without it, as if nothing were there", () => {
    const plain = token({ design: false, grants: [{ appId: "a", typeId: "t", read: true, write: true, changeMine: true, run: false }] });
    for (const call of [
      () => design.steps(plain),
      () => design.readSteps(plain, ["data.save"]),
      () => design.formats(plain),
      () => design.format(plain, "app"),
      () => design.guide(plain),
      () => design.exampleList(plain),
      () => design.example(plain, "memos"),
    ])
      expect(call).toThrow("Not Found");
  });
});
