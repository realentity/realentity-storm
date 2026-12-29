import {
  pipelineAcronymsAs,
  readAppPackage,
  toAppPackage,
  type AppExampleRecord,
  type AppExampleView,
  type AppIssue,
  type BundleCheckView,
  type BundleDocument,
  type ExampleUpdateCheckView,
} from "@realentity/storm-shared";
import { apps as appResources, pipelines as pipelineResources, type Prisma } from "@realentity/storm-db";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { parse as parseYaml } from "yaml";
import { PrismaService } from "../database/prisma.service";
import { BundlesService } from "./bundles.service";
import { EXAMPLE_FILES, fingerprintOf, type ExampleFiles } from "./example-files";

/** What an update from the example would save, worked out before the check. */
interface Plan {
  appId: string;
  record: AppExampleRecord;
  example: { id: string; name: string };
  file: string;
  /** The example as the App has it: its title and acronym, its pipelines' acronyms; null when it can't be matched. */
  text: string | null;
  setup: AppExampleRecord["needs"] | null;
  /** By the example's pipelines left in it, in order: the key of each, and the App's pipeline it updates (null: new). */
  keys: (string | undefined)[];
  expected: (string | null)[];
  kept: { pipelineId: string; name: string }[];
  skipped: string[];
  problems: AppIssue[];
}

/**
 * Row 50: an App installed from one of Storm's examples, updated from it as an import is (M35-T5, `BundlesService`):
 * checked whole, what changes part by part, refused when its data doesn't allow it or it would break a pipeline it
 * keeps, all of it or nothing, a save point as every save. The App is the one asked by its id, under its own title and
 * acronym; each of the example's pipelines updates the one it became when it was installed (by id, recorded since row
 * 50; for an App installed before, the App's pipeline of its acronym, and the update stops when one has none), a
 * pipeline new in the example comes in off, and a new version never switches a pipeline on or off. What the example
 * no longer has is kept as it is, and listed; one deleted since is not added back. Nothing is ever deleted.
 */
@Injectable()
export class ExampleUpdatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bundles: BundlesService,
    @Inject(EXAMPLE_FILES) private readonly examples: ExampleFiles,
  ) {}

  /** The example the App was installed from, and whether Storm's is newer; null when it is none of Storm's. */
  async of(userId: string, appId: string): Promise<AppExampleView | null> {
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }, { select: { example: true } });
    if (!app) throw new NotFoundException();
    const record = app.example as AppExampleRecord | null;
    const file = record ? this.examples()[record.id] : undefined;
    if (!record || file === undefined) return null;
    return { id: record.id, name: readAppPackage(file).name, newer: record.fingerprint ? record.fingerprint !== fingerprintOf(file) : null };
  }

  /** What the update would do, nothing saved. */
  async check(userId: string, appId: string): Promise<ExampleUpdateCheckView> {
    const plan = await this.plan(userId, appId);
    const view = plan.text ? await this.bundles.check(userId, plan.text, "update") : EMPTY;
    return viewOf(plan, view);
  }

  /** The App updated from its example, with its pipelines; then it is as Storm's example is now. */
  async update(userId: string, appId: string): Promise<ExampleUpdateCheckView> {
    const plan = await this.plan(userId, appId);
    if (!plan.text) throw new BadRequestException({ message: plan.problems[0]?.message ?? "Nothing to update", ...viewOf(plan, EMPTY) });
    const saved = await this.bundles.save(
      userId,
      { text: plan.text, mode: "update" },
      {
        guard: (view) => {
          const wrong = mismatches(plan, view);
          if (wrong.length > 0) throw new ConflictException({ message: wrong[0].message, ...viewOf(plan, view) });
        },
        // By the example's keys: the file saved keys its pipelines by the App's acronyms.
        saved: async (view) => {
          const items = view.items.filter((i) => i.kind === "pipeline");
          const now = Object.fromEntries(plan.keys.flatMap((key, i) => (key && items[i]?.id ? [[key, items[i].id]] : [])));
          // One deleted since stays recorded as it was, so a later update doesn't bring it back either.
          const record: AppExampleRecord = {
            id: plan.record.id,
            needs: plan.setup ?? plan.record.needs,
            fingerprint: fingerprintOf(plan.file),
            pipelines: { ...plan.record.pipelines, ...now },
          };
          await appResources.update(this.prisma.client, { userId }, { kind: "app", id: appId }, { example: record as unknown as Prisma.InputJsonValue });
        },
      },
    );
    return viewOf(plan, saved);
  }

  private async plan(userId: string, appId: string): Promise<Plan> {
    const app = await appResources.tryGet(
      this.prisma.client,
      { userId },
      { kind: "app", id: appId },
      { select: { appId: true, name: true, acronym: true, example: true } },
    );
    if (!app) throw new NotFoundException();
    const record = app.example as AppExampleRecord | null;
    const file = record ? this.examples()[record.id] : undefined;
    if (!record || file === undefined) throw new NotFoundException("This App wasn't installed from one of Storm's examples");
    const written = readAppPackage(file, app.name, app.acronym);
    const example = { id: record.id, name: readAppPackage(file).name };
    const own = await pipelineResources.list(this.prisma.client, { userId }, { where: { appId }, select: { pipelineId: true, acronym: true, name: true } });
    const others = await pipelineResources.list(this.prisma.client, { userId }, { where: { appId: { not: appId } }, select: { acronym: true } });
    const taken = new Set(others.map((p) => p.acronym));

    const problems: AppIssue[] = written.errors.map((e) => ({ path: e.path, message: e.message }));
    const to = new Map<string, string>();
    const documents: BundleDocument[] = [];
    const keys: (string | undefined)[] = [];
    const expected: (string | null)[] = [];
    const skipped: string[] = [];
    for (const document of written.documents) {
      if (document.kind !== "pipeline") {
        documents.push(document);
        continue;
      }
      const parsed = (parseYaml(document.source) ?? {}) as { acronym?: unknown; title?: unknown };
      const acronym = typeof parsed.acronym === "string" ? parsed.acronym : "";
      const title = typeof parsed.title === "string" ? parsed.title : (document.key ?? acronym);
      let match: { pipelineId: string; acronym: string } | undefined;
      if (record.pipelines) {
        const id = document.key ? record.pipelines[document.key] : undefined;
        if (id) {
          match = own.find((p) => p.pipelineId === id);
          if (!match) {
            skipped.push(title);
            continue;
          }
        }
      } else {
        // Installed before row 50: the App's own pipeline of the acronym the example writes, never another App's. None:
        // new in the example, unless it may be one installed under another acronym (that one taken then: one of the
        // App's has its title, or another App's pipeline has the acronym), which isn't guessed.
        match = own.find((p) => p.acronym === acronym);
        if (!match && (own.some((p) => p.name === title) || taken.has(acronym))) {
          problems.push({
            path: "",
            message: `"${title}" can't be matched with one of this App's pipelines (it was installed before Storm recorded which is which): use Import YAML to update it`,
          });
          continue;
        }
      }
      if (match) to.set(acronym, match.acronym);
      documents.push(document);
      keys.push(document.key);
      expected.push(match?.pipelineId ?? null);
    }
    const used = new Set(expected.filter((id): id is string => id !== null));
    const kept = own.filter((p) => !used.has(p.pipelineId)).map((p) => ({ pipelineId: p.pipelineId, name: p.name }));
    const sources = pipelineAcronymsAs(documents, to);
    const text = problems.length > 0 ? null : toAppPackage(sources[0], sources.slice(1), written.setup);
    return { appId, record, example, file, text, setup: written.setup, keys, expected, kept, skipped, problems };
  }
}

const EMPTY: BundleCheckView = { ok: false, errors: [], items: [], broken: [], outside: [] };

/** What the import would change that isn't this App or the pipelines the example's became: refused. */
function mismatches(plan: Plan, view: BundleCheckView): AppIssue[] {
  const wrong: AppIssue[] = [];
  const app = view.items.find((i) => i.kind === "app");
  if (!app || app.id !== plan.appId) wrong.push({ path: "", message: "The example would be saved as another App: nothing was saved" });
  view.items
    .filter((i) => i.kind === "pipeline")
    .forEach((item, i) => {
      if (item.id !== (plan.expected[i] ?? null))
        wrong.push({ path: "", message: `"${item.name}" would replace a pipeline it wasn't installed as: nothing was saved` });
    });
  return wrong;
}

function viewOf(plan: Plan, view: BundleCheckView): ExampleUpdateCheckView {
  const wrong = plan.text ? mismatches(plan, view) : [];
  const errors = [...plan.problems, ...wrong, ...view.errors];
  return { ...view, ok: view.ok && errors.length === 0, errors, example: plan.example, kept: plan.kept, skipped: plan.skipped };
}
