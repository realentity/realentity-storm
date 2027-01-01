import {
  type BundleCheckView,
  type DesignCheckRequest,
  APP_FILE_APP_KEYS,
  AppDefinitionSchema,
  AppPackageSchema,
  AppPageSchema,
  NeedsSchema,
  PipelineDefinitionSchema,
  TriggerSchema,
} from "@realentity/storm-shared";
import { describeFormat, describeIndex, describeSteps, StepCatalog } from "@realentity/storm-steps";
import { Injectable, NotFoundException } from "@nestjs/common";
import { type AuthenticatedAccess } from "../auth/public.decorator";
import { APP_RULES, PIPELINE_RULES, STORM_PARTS } from "../builder/builder";
import { BundlesService } from "../bundles/bundles.service";
import { ExampleLookups } from "../builder/example-lookups";

/**
 * M82-T2: the parts of Storm's formats the Design right gives, each by its name; a new part is one more name. Each made
 * from its schema, as the builder's prompt is (M72-T1): a change of a schema reaches them, and they are the user's
 * Storm's own.
 */
export const FORMAT_PARTS = ["app_file", "app", "page", "pipeline", "trigger", "needs"] as const;
export type FormatPart = (typeof FORMAT_PARTS)[number];

const FORMAT_SUMMARY: Record<FormatPart, string> = {
  app_file: "an App with its pipelines in one file, as Export YAML writes it and Import YAML reads it",
  app: "an App: its types (fields, key, stages), pages, uses and needs",
  page: "a type's page: a list, a view, a form or a report",
  pipeline: "a pipeline: its trigger, needs and steps",
  trigger: "what starts a pipeline: manual, a schedule, an event, a webhook",
  needs: "what a pipeline or an App needs filled in when it is installed: credentials, settings, accounts",
};

const GUIDE_NOTE =
  "Storm's own rules for Apps and pipelines, as its builder follows them. Where they name the builder's chat tools " +
  "(build, edit_part, draft_type, list_runs), they say how its chat works: the App file you write is the same.";

/** A format by its part: its text, or null for a part there isn't. */
function formatOf(part: string): string | null {
  switch (part as FormatPart) {
    case "app_file":
      return appFile();
    case "app":
      return describeFormat(AppDefinitionSchema, { Needs: NeedsSchema, Page: AppPageSchema });
    case "page":
      return describeFormat(AppPageSchema);
    case "pipeline":
      return describeFormat(PipelineDefinitionSchema);
    case "trigger":
      return describeFormat(TriggerSchema);
    case "needs":
      return describeFormat(NeedsSchema);
    default:
      return null;
  }
}

/** The App file: `app:` (its keys from the schema), the App's own parts at the top, its pipelines by key. */
function appFile(): string {
  return [
    "One YAML document, as Export YAML writes it and Import YAML reads it:",
    `app: the App itself: ${describeFormat(AppPackageSchema.shape.app)}; and, as in part app, ${APP_FILE_APP_KEYS.filter((key) => key !== "title" && key !== "acronym").join(", ")}`,
    "types, pages, uses: at the top of the file, as in part app",
    "pipelines: each by its key, which is its acronym (a small letter, then letters, digits, _ or -); each a pipeline as in part pipeline, with its title and without app (it is this App's)",
    "What the file's App and pipelines name of each other (a button's run, run.finished's and flow.later's pipeline) is a pipeline's key; another App's is app/pipeline.",
  ].join("\n");
}

/**
 * M82-T2 (notes: apps through MCP): what an AI client needs to design an App with the user: Storm's steps, its formats,
 * its rules and its example Apps, from the same code as Storm's builder, so they say what the user's Storm can do. Only
 * with the Design right (else 404, as what isn't there); nothing of the user's.
 */
@Injectable()
export class DesignService {
  private readonly examples = new ExampleLookups();

  constructor(
    private readonly catalog: StepCatalog,
    private readonly bundles: BundlesService,
  ) {}

  /** The Design right, or 404. */
  assert(access: AuthenticatedAccess): void {
    if (!access.design) throw new NotFoundException();
  }

  /** Every step in one line: what it is for, its parameters' names, whether it has a side effect. */
  steps(access: AuthenticatedAccess): { text: string } {
    this.assert(access);
    return { text: describeIndex(this.catalog) };
  }

  /** The steps named, each whole; the ones there aren't, said. */
  readSteps(access: AuthenticatedAccess, types: string[]): { text: string; unknown: string[] } {
    this.assert(access);
    return describeSteps(this.catalog, types.map((type) => type.trim()));
  }

  /** The parts of the formats there are, each with what it is. */
  formats(access: AuthenticatedAccess): { parts: { part: FormatPart; about: string }[] } {
    this.assert(access);
    return { parts: FORMAT_PARTS.map((part) => ({ part, about: FORMAT_SUMMARY[part] })) };
  }

  /** One part of the formats, whole. */
  format(access: AuthenticatedAccess, part: string): { part: FormatPart; text: string } {
    this.assert(access);
    const text = formatOf(part);
    if (text === null) throw new NotFoundException(`No format part ${part.slice(0, 40)}: one of ${FORMAT_PARTS.join(", ")}`);
    return { part: part as FormatPart, text };
  }

  /** Storm's rules for Apps and pipelines: the builder's, as its prompt has them. */
  guide(access: AuthenticatedAccess): { text: string } {
    this.assert(access);
    return { text: [GUIDE_NOTE, STORM_PARTS, PIPELINE_RULES, APP_RULES].join("\n").trimEnd() };
  }

  /**
   * M82-T3: the file checked as Import would take it, the import check itself without its save: the file's problems with
   * their lines; each App and pipeline new, an update (with what changes) or the same; the user's pipelines it would
   * break; what it names outside itself and what of the user's each binds to; what their saved data doesn't allow. Of
   * the user's: names, ids and counts, never a value. Nothing is saved, nothing runs.
   */
  check(access: AuthenticatedAccess, request: DesignCheckRequest): Promise<BundleCheckView> {
    this.assert(access);
    return this.bundles.check(access.userId, request.text, request.mode, request.acronym);
  }

  /** The example Apps: each one's id, what it is for, its types and pipelines. */
  exampleList(access: AuthenticatedAccess): { text: string } {
    this.assert(access);
    return { text: this.examples.list() };
  }

  /** One example App's file, whole. */
  example(access: AuthenticatedAccess, id: string): { id: string; text: string } {
    this.assert(access);
    const text = this.examples.read(id.trim());
    if (text === null) throw new NotFoundException("No such example: the list of examples gives their ids");
    return { id: id.trim(), text };
  }
}
