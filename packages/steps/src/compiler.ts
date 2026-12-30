import {
  ACCOUNT_STEPS,
  appAcronym,
  type AppDefinition,
  type AppUse,
  addedByHand,
  CRED_REFERENCE,
  SETTING_REFERENCE,
  SLOT_NAME,
  type Need,
  type Needs,
  FILE_KINDS,
  PipelineDefinitionSchema,
  parseReference,
  REFERENCE,
  referencePaths,
  TRANSFORMS,
  WHOLE_REFERENCE,
  type CompiledDefinition,
  type CompiledPolicy,
  type CompiledStep,
  type CompileIssue,
  type CompileResult,
  type PipelineDefinition,
  type PipelineStep,
  type ProvenanceRule,
  type TargetKind,
  type Trigger,
  hostMatches,
  isEventTrigger,
  mapToIssues,
  type DataType,
} from "@realentity/storm-shared";
import { parse as parseYaml } from "yaml";
import { type z } from "zod";
import { defaultCatalog, isJsonata, RETIRED_STEP_TYPES, type StepCatalog, type StepDefinition } from "./catalog";
import { triggerDataSchema, triggerTargetIssue } from "./triggers";
import { entityTypeInfo, entityTypeOf, mappedTypeInfo } from "./entity-types";
import { describeSchema, formatType, isAssignable, isOptional, navigate, UNKNOWN, type TypeInfo } from "./type-info";

const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** M59-T8: the steps a session's token may go into (in headers or query). */
const SESSION_TAKERS = ["http.request", "http.fetch"];

interface CompiledStepInfo {
  definition: StepDefinition;
  /** The forEach source path ("search.items"), when the step fans out. */
  forEach?: string;
  /** Its output typed by more than the catalog knows: data.read's items by their App type (M30). */
  output?: TypeInfo;
  /** data.read of a type pipelines write (M32): its items are what pages, feeds and emails said, never a target. */
  untrusted?: string;
  /** data.read (M47): the type its items are, so a check knows a field of mine in them. */
  entityType?: string;
  /**
   * M59-T8: its whole output is the user's own: data.read of a type of mine, or a data.map of only such (and of fields
   * of mine, settings and literals). What http.session may send.
   */
  mine?: boolean;
}

/** What a pipeline is compiled against besides the catalog: its App's current version (M30), found by the caller. */
export interface CompileContext {
  app?: AppDefinition;
}

interface Scope {
  step: PipelineStep;
  definition: StepDefinition;
  path: string;
  forEach?: string;
  itemType?: TypeInfo;
  /** The pipeline's trigger: {{trigger.*}} has its event's data. */
  trigger: Trigger;
  app?: AppDefinition;
}

type Resolution = { ok: true; type: TypeInfo; credential?: boolean } | { ok: false; message: string };

/**
 * Compiles a pipeline definition (docs/design.md §2.1–2.2): validates its structure and every step against the catalog,
 * checks {{references}} and their types, inserts the gates side-effect steps need, and derives the policy
 * (what side-effect steps may target). The runner only ever executes what this produced.
 */
export class PipelineCompiler {
  constructor(private readonly catalog: StepCatalog = defaultCatalog()) {}

  /** From YAML (or JSON, which is YAML). */
  compileText(text: string, context: CompileContext = {}): CompileResult {
    let parsed: unknown;
    try {
      parsed = parseYaml(text);
    } catch (error) {
      return { ok: false, errors: [{ path: "", message: `Not valid YAML: ${error instanceof Error ? error.message : String(error)}` }] };
    }
    return this.compile(parsed, context);
  }

  compile(input: unknown, context: CompileContext = {}): CompileResult {
    const structure = PipelineDefinitionSchema.safeParse(input);
    if (!structure.success) {
      return { ok: false, errors: structure.error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message })) };
    }
    const definition = structure.data;
    const errors: CompileIssue[] = [];
    const warnings: CompileIssue[] = [];
    const known = new Map<string, CompiledStepInfo>();
    const ids = new Set<string>();
    const policy: CompiledPolicy = {
      allowedDomains: [...definition.policy.allowedDomains],
      allowedRecipients: [...definition.policy.allowedRecipients],
      provenance: [],
    };
    const privateHosts: string[] = [];
    const ownHosts: string[] = [];
    // M74-T2c1: by its acronym.
    const app = definition.app && context.app && appAcronym(context.app) === definition.app ? context.app : undefined;
    if (definition.app && !app) errors.push({ path: "app", message: `there is no App "${definition.app}" (by its acronym)` });
    checkAppTrigger(definition.trigger, app, Boolean(definition.app), errors);

    definition.steps.forEach((step, index) => {
      const path = `steps[${index}]`;
      if (ids.has(step.id)) errors.push({ path: `${path}.id`, message: `"${step.id}" is used by an earlier step` });
      ids.add(step.id);

      const stepDefinition = this.catalog.get(step.type);
      if (!stepDefinition) {
        const instead = Object.hasOwn(RETIRED_STEP_TYPES, step.type) ? RETIRED_STEP_TYPES[step.type] : undefined;
        errors.push({ path: `${path}.type`, message: instead ? `no longer a step type: ${instead}` : `unknown step type "${step.type}"` });
        return;
      }

      const scope: Scope = { step, definition: stepDefinition, path, trigger: definition.trigger, app };
      if (step.forEach) {
        const source = referencePath(step.forEach);
        const resolved = this.resolve(source, { ...scope }, known);
        if (!resolved.ok) {
          errors.push({ path: `${path}.forEach`, message: resolved.message });
        } else if (resolved.type.kind !== "array" && resolved.type.kind !== "unknown") {
          errors.push({ path: `${path}.forEach`, message: `{{${source}}} is a ${formatType(resolved.type)}, not a list` });
        } else {
          scope.forEach = source;
          scope.itemType = resolved.type.kind === "array" ? resolved.type.element : UNKNOWN;
        }
      }

      if (step.when) {
        const resolved = this.resolve(referencePath(step.when), scope, known);
        if (!resolved.ok) errors.push({ path: `${path}.when`, message: resolved.message });
      }

      for (const field of stepDefinition.reads ?? []) {
        for (const [at, url] of literalUrls(step.with[field])) {
          const host = /^https?:\/\/([^/{}?#:]+)/i.exec(url)?.[1]?.toLowerCase();
          if (host && !definition.policy.allowedDomains.some((allowed) => hostMatches(host, [allowed]))) {
            errors.push({
              path: `${path}.with.${field}${at}`,
              message: `${host} isn't in policy.allowedDomains: add it there to read from it`,
            });
          }
        }
      }

      if (stepDefinition.sideEffect && step.retries) {
        errors.push({ path: `${path}.retries`, message: "side-effect steps are never retried automatically" });
      }

      this.checkInputs(scope, known, errors);
      const entities = this.checkEntitySteps(scope, Boolean(definition.app), known, errors);
      const session = step.type === "http.session" ? this.checkSession(scope, known, errors) : {};
      // M59-T8: a data.map of only what is the user's own is the user's own.
      const mapped = step.type === "data.map" && referencesIn(step.with.from).every((r) => this.isOwnReference(r, scope, known)) ? { mine: true } : {};
      if (stepDefinition.sideEffect) this.collectTargets(scope, known, policy, errors);
      if (stepDefinition.checks && this.checkAddress(scope, stepDefinition.checks, known, errors)) privateHosts.push(step.id);
      for (const field of stepDefinition.ownExpression ?? []) this.checkOwnExpression(scope, field, known, errors);
      if (stepDefinition.ownAddress && this.isOwnAddress(scope, stepDefinition.ownAddress, known)) ownHosts.push(step.id);
      known.set(step.id, { definition: stepDefinition, forEach: scope.forEach, ...entities, ...session, ...mapped });
    });

    for (const [type] of Object.entries(definition.limits)) {
      const limited = this.catalog.get(type);
      if (!limited) errors.push({ path: `limits.${type}`, message: `unknown step type "${type}"` });
      // The runner applies limits before a side effect executes (docs/design.md §2.2); elsewhere they would do nothing.
      else if (!limited.sideEffect) errors.push({ path: `limits.${type}`, message: "only side-effect steps have rate limits" });
    }

    const steps = errors.length === 0 ? this.placeGates(definition.steps, known, errors, warnings) : [];
    if (errors.length > 0) return { ok: false, errors };

    if (privateHosts.length > 0) policy.privateHosts = privateHosts;
    if (ownHosts.length > 0) policy.ownHosts = ownHosts;
    policy.allowedDomains = unique(policy.allowedDomains);
    policy.allowedRecipients = unique(policy.allowedRecipients);
    const needs = collectNeeds(definition, app, errors);
    if (errors.length > 0) return { ok: false, errors };
    const { needs: _written, ...rest } = definition;
    const compiled: CompiledDefinition = { ...rest, steps, ...(Object.keys(needs).length > 0 ? { needs } : {}) };
    return { ok: true, definition: compiled, policy, warnings };
  }

  /** Every input field: known, present when required, references valid and type-compatible, literals valid. */
  private checkInputs(scope: Scope, known: Map<string, CompiledStepInfo>, errors: CompileIssue[]): void {
    const shape = scope.definition.input.shape as Record<string, z.ZodType>;
    const provided = scope.step.with;

    for (const key of Object.keys(provided)) {
      const retired = scope.definition.retired;
      if (retired && Object.hasOwn(retired, key)) {
        // M77-T4: one it had and has no more: what to write instead.
        errors.push({ path: `${scope.path}.with.${key}`, message: `no longer a parameter of ${scope.step.type}: ${retired[key]}` });
      } else if (!(key in shape)) {
        errors.push({
          path: `${scope.path}.with.${key}`,
          message: `unknown parameter for ${scope.step.type} (parameters: ${Object.keys(shape).join(", ")})`,
        });
      }
    }

    for (const [key, fieldSchema] of Object.entries(shape)) {
      const fieldPath = `${scope.path}.with.${key}`;
      if (!(key in provided)) {
        if (!isOptional(fieldSchema)) errors.push({ path: fieldPath, message: "is required" });
        continue;
      }
      const value = provided[key];

      let hasReferences = false;
      let credentialUsed = false;
      for (const reference of referencesIn(value)) {
        hasReferences = true;
        const resolved = this.resolve(reference, scope, known);
        const from = known.get(reference.split(".")[0] ?? "");
        if (!resolved.ok) errors.push({ path: fieldPath, message: resolved.message });
        else if (resolved.credential) credentialUsed = true;
        // M59-T8: a session's token only where it is sent, to the host that gave it (the worker checks the host).
        else if (from?.definition.type === "http.session" && !(SESSION_TAKERS.includes(scope.step.type) && ["headers", "query"].includes(key))) {
          errors.push({
            path: fieldPath,
            message: `{{${reference}}} is a session's token: it goes only in http.request's or http.fetch's headers or query, to the host that gave it`,
          });
        }
        // M52: an encrypted field's value only where the step opens it as it sends, or keeps it sealed.
        else if (resolved.type.kind === "sealed" && !sealedFields(scope.definition).includes(key)) {
          const accepts = sealedFields(scope.definition);
          errors.push({
            path: fieldPath,
            message:
              accepts.length > 0
                ? `{{${reference}}} is encrypted: ${scope.step.type} takes it only in ${accepts.join(", ")}`
                : `{{${reference}}} is encrypted: only http.request sends it (in headers, query or body), and data.save keeps it; it never reaches ${scope.step.type}`,
          });
        }
      }
      // M52-T9: each transform known, with its argument when it takes one.
      for (const raw of rawReferencesIn(value)) {
        for (const issue of this.transformIssues(raw, scope, known)) errors.push({ path: fieldPath, message: issue });
      }
      const accepts = scope.definition.acceptsCredentials;
      if (credentialUsed && (!accepts || (Array.isArray(accepts) && !accepts.includes(key)))) {
        errors.push({
          path: fieldPath,
          message: Array.isArray(accepts)
            ? `${scope.step.type} takes credentials ({{cred:…}}) only in ${accepts.join(" and ")}`
            : `${scope.step.type} can't receive credentials ({{cred:…}}); they never reach the LLM or notifications`,
        });
      }

      const whole = typeof value === "string" ? WHOLE_REFERENCE.exec(value) : null;
      if (whole?.[1]) {
        const parsed = parseReference(whole[1].trim());
        const base = this.resolve(parsed.path, scope, known);
        // A transformed value is text (an encrypted one stays encrypted until it is sent).
        const resolved: Resolution =
          parsed.transforms.length === 0 || !base.ok
            ? base
            : { ok: true, type: base.type.kind === "sealed" ? base.type : { kind: "string" } };
        const expected = describeSchema(fieldSchema);
        if (resolved.ok && !isAssignable(resolved.type, expected)) {
          errors.push({
            path: fieldPath,
            message: `expects ${formatType(expected)} but {{${whole[1].trim()}}} is ${formatType(resolved.type)}`,
          });
        }
      } else if (!hasReferences) {
        const literal = fieldSchema.safeParse(value);
        if (!literal.success) {
          for (const issue of literal.error.issues)
            errors.push({ path: `${fieldPath}${issue.path.length ? `.${formatPath(issue.path)}` : ""}`, message: issue.message });
        }
      } else if (
        typeof value === "string" &&
        describeSchema(fieldSchema).kind !== "string" &&
        describeSchema(fieldSchema).kind !== "unknown"
      ) {
        errors.push({ path: fieldPath, message: `expects ${formatType(describeSchema(fieldSchema))}; text with references is a string` });
      } else if (typeof value === "object" && value !== null) {
        // Its literal parts checked now (a number where text goes, a field missing): only the parts with references wait
        // for the runner, which checks them once resolved.
        const literal = fieldSchema.safeParse(value);
        for (const issue of literal.success ? [] : literal.error.issues) {
          if (referencesIn(valueAt(value, issue.path)).length > 0) continue;
          errors.push({ path: `${fieldPath}${issue.path.length ? `.${formatPath(issue.path)}` : ""}`, message: issue.message });
        }
      }
    }

    // A rule between inputs (http.check's HEAD with contains), when all of them are written out: checked now, as each
    // field is; with references, by the runner once they are resolved.
    if (referencesIn(provided).length === 0 && !errors.some((e) => e.path.startsWith(`${scope.path}.with`))) {
      const whole = scope.definition.input.safeParse(provided);
      for (const issue of whole.success ? [] : whole.error.issues) {
        if (issue.code !== "custom") continue;
        errors.push({ path: `${scope.path}.with${issue.path.length ? `.${formatPath(issue.path)}` : ""}`, message: issue.message });
      }
    }
  }

  /**
   * data.save with `type` and data.read (M30): the type is one of the App's, and the fields they name are its fields;
   * a pipeline never writes a field of mine. data.read's items are typed by the type, so {{item.salery}} is a mistake.
   */
  private checkEntitySteps(
    scope: Scope,
    inApp: boolean,
    known: Map<string, CompiledStepInfo>,
    errors: CompileIssue[],
  ): Pick<CompiledStepInfo, "output" | "untrusted" | "entityType" | "mine"> {
    const { step, path } = scope;
    if (step.type === "file.keep") {
      this.checkFileKeep(scope, inApp, errors);
      return {};
    }
    if (step.type !== "data.save" && step.type !== "data.read" && step.type !== "data.dedupe" && step.type !== "data.mapTo") return {};
    const typeName = step.type === "data.dedupe" ? step.with.againstType : step.with.type;
    if (typeof typeName !== "string") return {};
    const at = `${path}.with`;
    if (!inApp) {
      errors.push({ path: `${at}.type`, message: "data types belong to an App: say which with `app:` at the top of the pipeline" });
      return {};
    }
    if (!scope.app) return {}; // the missing App is already said
    // M66: another App's type this App uses: data.read only.
    const use = Object.hasOwn(scope.app.uses ?? {}, typeName) ? scope.app.uses![typeName] : undefined;
    if (use && step.type === "data.mapTo") {
      errors.push({ path: `${at}.type`, message: `${typeName} is another App's type (uses:): this App only reads it` });
      return {};
    }
    if (use) return checkUseRead(scope, typeName, use, errors);
    const type = entityTypeOf(scope.app, typeName);
    if (!type) {
      const uses = Object.keys(scope.app.uses ?? {});
      const listed = uses.length ? "; uses: " + uses.join(", ") : "";
      errors.push({
        path: `${at}.type`,
        message: `"${scope.app.title}" has no type "${typeName}" (types: ${Object.keys(scope.app.types).join(", ")}${listed})`,
      });
      return {};
    }
    const fieldIssue = (field: unknown, where: string, extra: string[] = []) => {
      if (typeof field === "string" && referencesIn(field).length > 0) {
        errors.push({ path: where, message: "names a field of the type as it is, not through a reference" });
        return;
      }
      if (typeof field !== "string" || extra.includes(field) || field in type.fields) return;
      if (field.startsWith("@stages.") && step.type === "data.read") {
        const message = !type.stages
          ? `${typeName} has no stages`
          : step.with.stageDates !== true
            ? `${field} needs stageDates: true`
            : `"${field.slice(8)}" is not a state of ${typeName} (states: ${type.stages.states.join(", ")})`;
        errors.push({ path: where, message });
        return;
      }
      errors.push({ path: where, message: `${typeName} has no field "${field}" (fields: ${Object.keys(type.fields).join(", ")})` });
    };
    // M71: data.read's stageDates: when each entity first reached each of its type's states, "@stages.applied".
    const stageDates = step.with.stageDates === true && type.stages ? type.stages.states.map((state) => `@stages.${state}`) : [];
    if (step.type === "data.read" && step.with.stageDates === true && !type.stages) {
      errors.push({ path: `${at}.stageDates`, message: `${typeName} has no stages` });
    }

    if (step.type === "data.dedupe") return {};
    // M75-T1: a mapper names the type's fields, each by the path of its value; its items are typed by what it maps.
    if (step.type === "data.mapTo") return checkMapTo(type, typeName, step.with.fields, at, errors);
    if (step.type === "data.save") {
      const stage = step.with.stage;
      if (typeof stage === "string" && referencesIn(stage).length === 0) {
        if (!type.stages) errors.push({ path: `${at}.stage`, message: `${typeName} has no stages` });
        else if (!type.stages.states.includes(stage)) {
          errors.push({
            path: `${at}.stage`,
            message: `"${stage}" is not a state of ${typeName} (states: ${type.stages.states.join(", ")})`,
          });
        }
      }
      if (type.mine) {
        errors.push({ path: `${at}.type`, message: `${typeName} is a type of mine: pipelines read it, only the user writes it` });
        return {};
      }
      // M45: what I added by hand isn't in a pipeline's whole list, and a complete save would mark it removed.
      if (step.with.complete === true && addedByHand(scope.app, typeName)) {
        errors.push({
          path: `${at}.complete`,
          message: `${typeName} is added by hand too: a pipeline's list isn't the whole of it, so it can't be complete`,
        });
      }
      // M77-T4: `collection` and `key` are retired (StepDefinition.retired): the type's key identifies its data items.
      if (Array.isArray(step.with.fields)) step.with.fields.forEach((field, i) => fieldIssue(field, `${at}.fields[${i}]`));
      const items = typeof step.with.items === "string" ? WHOLE_REFERENCE.exec(step.with.items)?.[1]?.trim() : undefined;
      const resolved = items ? this.resolve(items, scope, known) : undefined;
      const element = resolved?.ok && resolved.type.kind === "array" ? resolved.type.element : undefined;
      if (element?.kind === "object") {
        for (const [name, field] of Object.entries(type.fields)) {
          const found = navigate(element, name.split("."));
          if (field.mine && found.ok && found.type.kind !== "unknown") {
            errors.push({ path: `${at}.items`, message: `${typeName}.${name} is mine: a pipeline can't write it` });
          }
        }
        const stage = type.stages?.field;
        if (stage && stage in element.fields && !type.stages!.moves.some((m) => m.by.includes("pipeline"))) {
          errors.push({ path: `${at}.items`, message: `${typeName}.${stage} is moved only by the user: no move of it is by: [pipeline]` });
        }
      }
      return {};
    }

    // M52: an encrypted field is never compared or ordered by: its value is sealed.
    const sealedIssue = (field: unknown, where: string, what: string) => {
      if (typeof field === "string" && (type.fields[field]?.encrypted || type.fields[field]?.type === "credential"))
        errors.push({ path: where, message: `${typeName}.${field} is encrypted: it can't be ${what}` });
    };
    if (Array.isArray(step.with.where)) {
      step.with.where.forEach((condition, i) => {
        if (!condition || typeof condition !== "object") return;
        fieldIssue((condition as { field?: unknown }).field, `${at}.where[${i}].field`, stageDates);
        sealedIssue((condition as { field?: unknown }).field, `${at}.where[${i}].field`, "a condition");
      });
    }
    if (typeof step.with.sort === "string") {
      fieldIssue(step.with.sort.replace(/^-/, ""), `${at}.sort`, ["@firstSeen", "@lastSeen", ...stageDates]);
      sealedIssue(step.with.sort.replace(/^-/, ""), `${at}.sort`, "sorted by");
    }
    return {
      output: { kind: "object", fields: { items: { kind: "array", element: entityTypeInfo(type) }, count: { kind: "number" } } },
      ...(type.mine ? { mine: true } : { untrusted: typeName }),
      entityType: typeName,
    };
  }

  /**
   * M47: a check's address (http.check's url, net.check's host) is written in the pipeline, or is exactly a field of mine
   * of an App entity: {{item.url}} in a loop over data.read's items, or {{trigger.item.url}}. Never from emails, pages,
   * webhooks or other steps' output, which someone else may have written. True when it is a field of mine: the only
   * address that may be private.
   */
  private checkAddress(scope: Scope, field: string, known: Map<string, CompiledStepInfo>, errors: CompileIssue[]): boolean {
    const value = scope.step.with[field];
    if (typeof value !== "string") return false;
    const at = `${scope.path}.with.${field}`;
    const whole = WHOLE_REFERENCE.exec(value)?.[1]?.trim();
    const why =
      "a check's address is written in the pipeline, or is exactly a field of mine of an App's data item (a Monitor's url you " +
      "typed: {{item.url}} over data.read's items, or {{trigger.item.url}}), never from emails, pages or other steps";
    if (!whole) {
      if (referencesIn(value).length > 0) errors.push({ path: at, message: why });
      return false;
    }
    if (this.isMineField(whole, scope, known)) return true;
    errors.push({ path: at, message: `{{${whole}}} isn't a field of mine: ${why}` });
    return false;
  }

  /**
   * The expression a check judges a page by (http.check's match) is the user's, as its address: written in the
   * pipeline (then it must be JSONata), or exactly a field of mine. The answer says whether the page matched, so an
   * expression from an email, a webhook or another step could read a private page bit by bit.
   */
  private checkOwnExpression(scope: Scope, field: string, known: Map<string, CompiledStepInfo>, errors: CompileIssue[]): void {
    const value = scope.step.with[field];
    if (typeof value !== "string") return;
    const at = `${scope.path}.with.${field}`;
    if (referencesIn(value).length === 0) {
      if (value.trim() && !isJsonata(value)) errors.push({ path: at, message: "a JSONata expression (see jsonata.org), e.g. status = \"ok\"" });
      return;
    }
    const whole = WHOLE_REFERENCE.exec(value)?.[1]?.trim();
    if (whole && this.isMineField(whole, scope, known)) return;
    errors.push({
      path: at,
      message:
        `${field} is written in the pipeline, or is exactly a field of mine of an App's data item ({{item.${field}}} over ` +
        "data.read's items of a type whose field is mine), never from emails, pages, webhooks or other steps: it would " +
        "say what a page of yours holds",
    });
  }

  /**
   * M59-T6: a read's address (http.fetch's url) that is exactly a field of mine of an App entity, as a check's may be:
   * its host is then read though not in allowedDomains. Anything else is read as before, on allowedDomains only.
   */
  /**
   * M59-T8: http.session sends only what the user typed: in headers and body, literals, a secret (a credential, an
   * encrypted or credential field) and the user's own data; at least one secret, so it is a login (a POST that does
   * something is http.request, behind its gate). Its output: each field of `keep`, sealed.
   */
  private checkSession(scope: Scope, known: Map<string, CompiledStepInfo>, errors: CompileIssue[]): Pick<CompiledStepInfo, "output"> {
    let secret = false;
    for (const key of ["headers", "body"] as const) {
      for (const reference of referencesIn(scope.step.with[key])) {
        const resolved = this.resolve(reference, scope, known);
        if (!resolved.ok) continue; // said by checkInputs
        if (resolved.credential || resolved.type.kind === "sealed") secret = true;
        // Through a data.map its kind isn't known here: it may be the secret (the worker refuses a login without one).
        else if (resolved.type.kind === "unknown" && this.isOwnReference(reference, scope, known)) secret = true;
        else if (!this.isOwnReference(reference, scope, known)) {
          errors.push({
            path: `${scope.path}.with.${key}`,
            message: `{{${reference}}} isn't yours: http.session sends only what you typed (literals, fields of a type of mine, an encrypted field or a credential), never outside data, another step's output or LLM text`,
          });
        }
      }
    }
    if (!secret) {
      errors.push({
        path: `${scope.path}.with.body`,
        message: "http.session is a login: it needs a secret in body or headers (an encrypted field, a credential field or {{cred:name}}); a request that changes something is http.request, behind its gate",
      });
    }
    const keep = Array.isArray(scope.step.with.keep) ? scope.step.with.keep.filter((k): k is string => typeof k === "string") : [];
    return { output: { kind: "object", fields: Object.fromEntries(keep.map((k) => [k, { kind: "sealed" }])) } };
  }

  /**
   * M59-T8: a reference to what is the user's own: a setting, a field of mine ({{item.x}} over data.read's items,
   * {{trigger.item.x}}), or a step whose whole output is theirs (`mine`), an item of it too.
   */
  private isOwnReference(reference: string, scope: Scope, known: Map<string, CompiledStepInfo>): boolean {
    const root = reference.split(".")[0] ?? "";
    if (root === "setting") return true;
    if (root === "item" || root === "trigger") {
      if (this.isMineField(reference, scope, known)) return true;
      return root === "item" && known.get((scope.forEach ?? "").split(".")[0] ?? "")?.mine === true;
    }
    return known.get(root)?.mine === true;
  }

  private isOwnAddress(scope: Scope, field: string, known: Map<string, CompiledStepInfo>): boolean {
    const value = scope.step.with[field];
    const whole = typeof value === "string" ? WHOLE_REFERENCE.exec(value)?.[1]?.trim() : undefined;
    return whole !== undefined && this.isMineField(whole, scope, known);
  }

  /** {{item.x}} over data.read's items, or {{trigger.item.x}}: x is a field of mine of that type. */
  private isMineField(source: string, scope: Scope, known: Map<string, CompiledStepInfo>): boolean {
    if (!scope.app) return false;
    // M66-T6: over a use's items, a field the use lists under mine:.
    const read = known.get((scope.forEach ?? "").split(".")[0] ?? "")?.untrusted;
    if (read && source.startsWith("item.") && scope.app.uses && Object.hasOwn(scope.app.uses, read)) return useMineField(source, scope, read) !== null;
    let typeName: string | undefined;
    let field: string;
    if (source.startsWith("item.")) {
      const [stepId, output, ...rest] = (scope.forEach ?? "").split(".");
      if (output !== "items" || rest.length > 0) return false;
      typeName = known.get(stepId ?? "")?.entityType;
      field = source.slice("item.".length);
    } else if (source.startsWith("trigger.item.")) {
      typeName = triggerEntityType(scope.trigger, scope.app) ? (scope.trigger as { type?: string }).type : undefined;
      field = source.slice("trigger.item.".length);
    } else {
      return false;
    }
    const type = typeName ? entityTypeOf(scope.app, typeName) : undefined;
    if (!type || !type.fields[field]) return false;
    return type.mine || type.fields[field].mine;
  }

  /** file.keep (M46-T4): into a file or image field of one of the App's types that pipelines may write. */
  private checkFileKeep(scope: Scope, inApp: boolean, errors: CompileIssue[]): void {
    const at = `${scope.path}.with`;
    const { type: typeName, field: fieldName } = scope.step.with;
    if (!inApp) {
      errors.push({ path: `${at}.type`, message: "files belong to an App: say which with `app:` at the top of the pipeline" });
      return;
    }
    if (!scope.app || typeof typeName !== "string" || typeof fieldName !== "string") return;
    const type = entityTypeOf(scope.app, typeName);
    if (!type) {
      errors.push({
        path: `${at}.type`,
        message: `"${scope.app.title}" has no type "${typeName}" (types: ${Object.keys(scope.app.types).join(", ")})`,
      });
      return;
    }
    const field = type.fields[fieldName];
    const files = Object.entries(type.fields).flatMap(([name, f]) => (FILE_KINDS.includes(f.type) ? [name] : []));
    if (!field || !FILE_KINDS.includes(field.type)) {
      errors.push({
        path: `${at}.field`,
        message: `${typeName}.${fieldName} isn't a file or an image (${files.length ? `those: ${files.join(", ")}` : "it has none"})`,
      });
    } else if (type.mine || field.mine) {
      errors.push({ path: `${at}.field`, message: `${typeName}.${fieldName} is mine: a pipeline can't write it` });
    }
  }

  /** M52-T9: what is wrong with a reference's transforms: an unknown one, a missing or extra argument, one on a credential. */
  private transformIssues(raw: string, scope: Scope, known: Map<string, CompiledStepInfo>): string[] {
    const { path, transforms } = parseReference(raw);
    if (transforms.length === 0) return [];
    if (path.startsWith("cred:")) return [`{{${raw}}}: a credential takes no transform; it is opened as it is sent`];
    const names = Object.keys(TRANSFORMS);
    return transforms.flatMap((t) => {
      const known_ = Object.hasOwn(TRANSFORMS, t.name) ? TRANSFORMS[t.name as keyof typeof TRANSFORMS] : undefined;
      if (!known_) return [`{{${raw}}}: there is no transform "${t.name}" (transforms: ${names.join(", ")})`];
      if (known_.argument && !t.argument) return [`{{${raw}}}: ${t.name} takes a reference to what it uses, e.g. ${t.name}: key.json.key`];
      if (!known_.argument && t.argument !== undefined) return [`{{${raw}}}: ${t.name} takes nothing after it`];
      if (!t.argument) return [];
      const argument = this.resolve(t.argument, scope, known);
      if (!argument.ok) return [`{{${raw}}}: ${argument.message}`];
      if (!["string", "unknown"].includes(argument.type.kind))
        return [`{{${raw}}}: ${t.name}'s ${t.argument} is ${formatType(argument.type)}, not text`];
      return [];
    });
  }

  /**
   * Resolves a reference path in the scope of a step: {{step.field}}, {{item.field}}, {{cred:slot}} or (M50)
   * {{setting.slot}}.
   */
  private resolve(path: string, scope: Scope, known: Map<string, CompiledStepInfo>): Resolution {
    if (path.startsWith("cred:")) {
      return SLOT_NAME.test(path.slice("cred:".length))
        ? { ok: true, type: { kind: "string" }, credential: true }
        : { ok: false, message: `{{${path}}} is not a valid credential slot (lowercase letters, digits, _ or -)` };
    }
    const [root, ...rest] = path.split(".");
    if (!root || rest.some((segment) => segment.length === 0)) return { ok: false, message: `{{${path}}} is not a valid reference` };

    if (root === "setting") {
      // M50: a setting the user typed for this pipeline or its App (checked against `needs` once all steps are read).
      return rest.length === 1 && SLOT_NAME.test(rest[0])
        ? { ok: true, type: { kind: "string" } }
        : { ok: false, message: `{{${path}}} is not a setting: {{setting.<slot>}}` };
    }

    if (root === "trigger") {
      const data = triggerDataSchema(scope.trigger);
      if (!data) return { ok: false, message: `{{${path}}} is only available in a pipeline triggered by an event or a webhook` };
      const result = navigate(triggerType(describeSchema(data), scope.trigger, scope.app), rest);
      return result.ok ? result : { ok: false, message: `{{${path}}}: ${result.message.replace("the output", "the trigger")}` };
    }

    if (root === "item") {
      if (!scope.itemType) return { ok: false, message: `{{${path}}} is only available in a step with forEach` };
      const result = navigate(scope.itemType, rest);
      return result.ok ? result : { ok: false, message: `{{${path}}}: ${result.message.replace("the output", "the item")}` };
    }

    const source = known.get(root);
    if (!source) {
      const later = scope.step.id === root ? "this step itself" : `"${root}", which is not an earlier step`;
      return { ok: false, message: `{{${path}}} refers to ${later}` };
    }
    const result = navigate(source.output ?? describeSchema(source.definition.output), rest);
    if (!result.ok) return { ok: false, message: `{{${path}}}: ${result.message}` };

    // A forEach step's output is per item. Steps iterating over the same list see the matching item's value;
    // anything else sees the list of all items' values.
    const aligned = source.forEach !== undefined && source.forEach === scope.forEach;
    return source.forEach && !aligned ? { ok: true, type: { kind: "array", element: result.type } } : result;
  }

  /** Target fields of a side-effect step: literals join the static allowlist, single references become provenance rules. */
  private collectTargets(scope: Scope, known: Map<string, CompiledStepInfo>, policy: CompiledPolicy, errors: CompileIssue[]): void {
    for (const [field, kind] of Object.entries(scope.definition.targets ?? {})) {
      const value = scope.step.with[field];
      if (value === undefined) continue;
      const values = Array.isArray(value) ? (value as unknown[]) : [value];
      for (const [i, entry] of values.entries()) {
        const path = `${scope.path}.with.${field}${Array.isArray(value) ? `[${i}]` : ""}`;
        const entity = entityTargetIssue(entry, scope, known);
        if (entity && "issue" in entity) {
          errors.push({ path, message: entity.issue });
          continue;
        }
        if (entity) {
          policy.provenance.push({ stepId: scope.step.id, field, kind, source: entity.source, data: entity.data });
          continue;
        }
        const issue = addTarget(entry, kind, scope.step.id, field, policy, (root) => known.get(root)?.definition, scope.trigger, scope.app);
        if (issue) errors.push({ path, message: issue });
      }
    }
  }

  /**
   * Checks authored gate.act steps and inserts the missing ones (docs/design.md §2.2): every side-effect step needs a gate
   * before it, for the same items. Gates can be added but not removed.
   */
  private placeGates(
    steps: PipelineStep[],
    known: Map<string, CompiledStepInfo>,
    errors: CompileIssue[],
    warnings: CompileIssue[],
  ): CompiledStep[] {
    const covered = new Set<string>();
    steps.forEach((step, index) => {
      if (step.type !== "gate.act") return;
      const target = step.with.for;
      const path = `steps[${index}].with.for`;
      const targetIndex = steps.findIndex((s) => s.id === target);
      const targetStep = steps[targetIndex];
      const targetInfo = typeof target === "string" ? known.get(target) : undefined;
      if (typeof target !== "string" || !targetStep || !targetInfo) {
        errors.push({ path, message: `"${String(target)}" is not a step of this pipeline` });
      } else if (!targetInfo.definition.sideEffect) {
        errors.push({ path, message: `"${target}" (${targetStep.type}) has no side effect to approve` });
      } else if (targetIndex < index) {
        errors.push({ path, message: `the gate must come before "${target}"` });
      } else if (known.get(step.id)?.forEach !== targetInfo.forEach) {
        errors.push({ path, message: `the gate must iterate over the same items as "${target}" (forEach)` });
      } else if (referencesAfter(targetStep, index, steps).length > 0) {
        const late = referencesAfter(targetStep, index, steps).join(", ");
        errors.push({
          path,
          message: `"${target}" uses ${late}, which run after the gate; move the gate after them so it can show the exact payload`,
        });
      } else if (covered.has(target)) {
        errors.push({ path, message: `"${target}" already has a gate` });
      } else {
        covered.add(target);
      }
    });

    const ids = new Set(steps.map((s) => s.id));
    const result: CompiledStep[] = [];
    steps.forEach((step, index) => {
      const info = known.get(step.id);
      if (info?.definition.sideEffect && !covered.has(step.id)) {
        let id = `${step.id}Gate`;
        for (let n = 2; ids.has(id); n++) id = `${step.id}Gate${n}`;
        ids.add(id);
        result.push({
          id,
          type: "gate.act",
          ...(step.forEach ? { forEach: step.forEach } : {}),
          ...(step.when ? { when: step.when } : {}),
          with: { for: step.id },
          autoInserted: true,
        });
        warnings.push({ path: `steps[${index}]`, message: `inserted gate "${id}" before side-effect step "${step.id}"` });
      }
      result.push(step);
    });
    return result;
  }
}

/**
 * M75-T1: data.mapTo's fields: each a field of the type a pipeline writes, each path a path, the key mapped (mapToIssues,
 * as the mapper's page says them), a path written as it is, never through a reference. Its items are typed by the fields
 * it maps, so {{bills.items}} has those and no others; untrusted, as what pages, feeds and emails said.
 */
function checkMapTo(
  type: DataType,
  typeName: string,
  fields: unknown,
  at: string,
  errors: CompileIssue[],
): Pick<CompiledStepInfo, "output" | "untrusted" | "entityType"> {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return {}; // the schema says so
  const given = fields as Record<string, unknown>;
  for (const [name, path] of Object.entries(given)) {
    if (typeof path === "string" && referencesIn(path).length > 0)
      errors.push({ path: `${at}.fields.${name}`, message: "is the path of its value in an item, written as it is, not through a reference" });
  }
  for (const issue of mapToIssues(type, typeName, given)) {
    errors.push({ path: issue.field ? `${at}.fields.${issue.field}` : `${at}.type`, message: issue.message });
  }
  const mapped = Object.keys(given).filter((name) => Object.hasOwn(type.fields, name));
  return {
    output: {
      kind: "object",
      fields: {
        items: { kind: "array", element: mappedTypeInfo(type, mapped) },
        invalid: { kind: "array", element: { kind: "object", fields: { index: { kind: "number" }, key: { kind: "string" }, problems: { kind: "array", element: { kind: "string" } } } } },
      },
    },
    // Outside data, never the user's: no entityType, so no field of it counts as mine (a target).
    untrusted: typeName,
  };
}

/**
 * M66: a use of another App's type, in data.read: only its declared fields in `where` and `sort`, and its items are
 * only those fields. Their kinds are the chosen App's, known only when it runs, so they are typed as unknown: the
 * pipeline compiles the same before and after the use is filled. Never a target or a check's address (a field the
 * user typed there isn't one here yet), never written (data.save) nor deduplicated against.
 */
function checkUseRead(
  scope: Scope,
  typeName: string,
  use: AppUse,
  errors: CompileIssue[],
): Pick<CompiledStepInfo, "output" | "untrusted" | "entityType"> {
  const { step, path } = scope;
  const at = `${path}.with`;
  if (step.type !== "data.read") {
    const where = step.type === "data.dedupe" ? `${at}.againstType` : `${at}.type`;
    errors.push({ path: where, message: `${typeName} is ${use.from.app} › ${use.from.type} (uses:): this App only reads it, with data.read` });
    return {};
  }
  const declared = (field: unknown, where: string, extra: string[] = []) => {
    if (typeof field === "string" && referencesIn(field).length > 0) {
      errors.push({ path: where, message: "names a field of the type as it is, not through a reference" });
      return;
    }
    if (typeof field !== "string" || extra.includes(field) || use.fields.includes(field)) return;
    errors.push({ path: where, message: `${typeName} reads only the fields its use names (${use.fields.join(", ")}): add "${field}" there to use it` });
  };
  if (Array.isArray(step.with.where)) {
    step.with.where.forEach((condition, i) => {
      if (condition && typeof condition === "object") declared((condition as { field?: unknown }).field, `${at}.where[${i}].field`);
    });
  }
  if (typeof step.with.sort === "string") declared(step.with.sort.replace(/^-/, ""), `${at}.sort`, ["@firstSeen", "@lastSeen"]);
  const root: { kind: "object"; fields: Record<string, TypeInfo> } = { kind: "object", fields: {} };
  for (const name of use.fields) {
    let current = root;
    const segments = name.split(".");
    for (const segment of segments.slice(0, -1)) {
      let next = current.fields[segment];
      if (next?.kind !== "object") {
        next = { kind: "object", fields: {} };
        current.fields[segment] = next;
      }
      current = next;
    }
    current.fields[segments.at(-1)!] = UNKNOWN;
  }
  return {
    output: { kind: "object", fields: { items: { kind: "array", element: root }, count: { kind: "number" } } },
    untrusted: typeName,
  };
}

/** entity.changed (M30) watches a type of the pipeline's own App. */
function checkAppTrigger(trigger: Trigger, app: AppDefinition | undefined, inApp: boolean, errors: CompileIssue[]): void {
  if (!isEventTrigger(trigger) || (trigger.on !== "entity.changed" && trigger.on !== "entity.action")) return;
  if (!inApp) {
    errors.push({ path: "trigger.type", message: `${trigger.on} is about a type of the pipeline's App: say which with \`app:\`` });
    return;
  }
  if (!app || trigger.type === undefined) return;
  const type = entityTypeOf(app, trigger.type);
  if (!type) {
    errors.push({
      path: "trigger.type",
      message: `"${app.title}" has no type "${trigger.type}" (types: ${Object.keys(app.types).join(", ")})`,
    });
    return;
  }
  if (trigger.on !== "entity.changed") return;
  if (trigger.field && !(trigger.field in type.fields)) {
    errors.push({
      path: "trigger.field",
      message: `${trigger.type} has no field "${trigger.field}" (fields: ${Object.keys(type.fields).join(", ")})`,
    });
  }
  if (trigger.stage !== undefined) {
    if (!type.stages) errors.push({ path: "trigger.stage", message: `${trigger.type} has no stages` });
    else if (!type.stages.states.includes(trigger.stage)) {
      errors.push({
        path: "trigger.stage",
        message: `"${trigger.stage}" is not a state of ${trigger.type} (states: ${type.stages.states.join(", ")})`,
      });
    }
  }
}

/** The entity type of an entity.changed or entity.action trigger, when it names one of its App's. */
function triggerEntityType(trigger: Trigger, app: AppDefinition | undefined) {
  if (!isEventTrigger(trigger) || (trigger.on !== "entity.changed" && trigger.on !== "entity.action") || !trigger.type || !app)
    return undefined;
  return entityTypeOf(app, trigger.type);
}

/** {{trigger.item}} and {{trigger.before}} of entity.changed and entity.action, typed by the entity's type. */
function triggerType(data: TypeInfo, trigger: Trigger, app: AppDefinition | undefined): TypeInfo {
  const type = triggerEntityType(trigger, app);
  if (!type || data.kind !== "object") return data;
  const entity = entityTypeInfo(type);
  return { kind: "object", fields: { ...data.fields, item: entity, ...("before" in data.fields ? { before: entity } : {}) } };
}

/**
 * M66-T6: {{item.x}} in a loop over a use's items (`forEach: {{read.items}}`), x listed under the use's mine:; the field,
 * else null.
 */
function useMineField(source: string, scope: Scope, use: string): string | null {
  if (!source.startsWith("item.")) return null;
  const [, output, ...rest] = (scope.forEach ?? "").split(".");
  if (output !== "items" || rest.length > 0) return null;
  const field = source.slice("item.".length);
  return scope.app?.uses?.[use]?.mine?.includes(field) ? field : null;
}

/**
 * A target from data.read's items (M32): from a type of mine, which the user wrote on its form, as any other. One of a
 * type of the App that pipelines write holds what pages, feeds and emails said (M59-T5): `{{item.<field>}}` over
 * data.read's items of it is a target from data, approved once in Storm and then known to the App; anything else of it
 * (a data.mapTo's items, a list, a field it hasn't) is refused.
 */
function entityTargetIssue(
  value: unknown,
  scope: Scope,
  known: Map<string, CompiledStepInfo>,
): { issue: string } | { source: string; data: string } | null {
  const source = typeof value === "string" ? WHOLE_REFERENCE.exec(value)?.[1]?.trim() : undefined;
  if (!source) return null;
  const root = source.split(".")[0] ?? "";
  const step = root === "item" ? scope.forEach?.split(".")[0] : root;
  const untrusted = step ? known.get(step)?.untrusted : undefined;
  if (!untrusted) return null;
  // M66: another App's type: what it holds isn't a target here, whoever wrote it there; M66-T6: but a field its use
  // says is mine there (and only a type where it is fits), in a loop over its items.
  if (scope.app?.uses && Object.hasOwn(scope.app.uses, untrusted)) {
    const field = useMineField(source, scope, untrusted);
    if (field) return null;
    return {
      issue: `{{${source}}} can't be a target: ${untrusted} comes from another App (uses:); only a field its use lists under mine: ({{item.<field>}} over its items) can be`,
    };
  }
  if (overDataRead(scope, known, untrusted) && source.startsWith("item.")) return { source, data: untrusted };
  return {
    issue: `{{${source}}} can't be a target: ${untrusted} is written by pipelines, from what pages, feeds or emails said; only a field of it ({{item.<field>}} over data.read's items), approved at the gate in Storm, or a type of mine can be`,
  };
}

/**
 * M59-T5: a loop over data.read's items of the App's type `typeName` (its {{item.<field>}} is checked against the type
 * as every reference is).
 */
function overDataRead(scope: Scope, known: Map<string, CompiledStepInfo>, typeName: string): boolean {
  const [stepId, output, ...rest] = (scope.forEach ?? "").split(".");
  const read = known.get(stepId ?? "");
  return output === "items" && rest.length === 0 && read?.definition.type === "data.read" && read.entityType === typeName;
}

function addTarget(
  value: unknown,
  kind: TargetKind,
  stepId: string,
  field: string,
  policy: CompiledPolicy,
  stepOf: (stepId: string) => StepDefinition | undefined,
  trigger: Trigger,
  app?: AppDefinition,
): string | null {
  if (typeof value !== "string") return `a ${kind} target must be text or a single reference`;
  const whole = WHOLE_REFERENCE.exec(value);
  if (whole?.[1]) {
    const source = whole[1].trim();
    if (source.startsWith("cred:")) return "a credential can't be a target";
    if (source === "trigger" || source.startsWith("trigger.")) {
      // An entity of a type of mine (M32): the user wrote it on its form, so its fields may be targets.
      const entity = triggerEntityType(trigger, app);
      const mine = entity?.mine && source.startsWith("trigger.item.");
      // M59-T5: a field of one pipelines write: a target from data, approved once in Storm, then known to the App.
      const data = !mine && entity && Object.hasOwn(entity.fields, source.slice("trigger.item.".length)) && source.startsWith("trigger.item.");
      const issue = mine || data ? null : triggerTargetIssue(trigger, source);
      if (issue) return issue;
      policy.provenance.push({ stepId, field, kind, source, ...(data ? { data: (trigger as { type: string }).type } : {}) });
      return null;
    }
    // Targets come from data (a fetched email, a job posting), never from text an LLM wrote (docs/design.md §1.4).
    const root = stepOf(source.split(".")[0] ?? "");
    const fromPage = root?.pageFields?.includes(source.split(".")[1] ?? "") && source.split(".").length === 2;
    if (root?.llmOutput && !fromPage) return `a ${kind} can't come from LLM output ({{${source}}} is written by ${root.type})`;
    const rule: ProvenanceRule = { stepId, field, kind, source };
    policy.provenance.push(rule);
    return null;
  }
  const hasReferences = referencesIn(value).length > 0;
  if (kind === "recipient") {
    if (hasReferences) return "a recipient must be a literal address or a single reference";
    if (!EMAIL.test(value)) return `"${value}" is not an email address`;
    policy.allowedRecipients.push(value.toLowerCase());
    return null;
  }
  // domain: a literal URL, or a URL whose host is literal and only the path has references
  const host = /^https?:\/\/([^/{}?#:]+)(?::\d+)?(?:[/?#]|$)/i.exec(value)?.[1];
  if (!host)
    return hasReferences
      ? "the host of a target URL must be literal, or the whole URL a single reference"
      : `"${value}" is not an http(s) URL`;
  policy.allowedDomains.push(host.toLowerCase());
  return null;
}

/** Steps (by id) that `step` references and that come at or after position `index`. */
function referencesAfter(step: PipelineStep, index: number, steps: PipelineStep[]): string[] {
  const later = new Set(steps.slice(index).map((s) => s.id));
  const roots = [...referencesIn(step.with), ...(step.forEach ? referencesIn(step.forEach) : [])].map((r) => r.split(".")[0] ?? "");
  return [...new Set(roots.filter((root) => later.has(root)))];
}

/** All reference paths inside a value (strings anywhere in arrays and objects), transforms' arguments too (M52-T9). */
export function referencesIn(value: unknown): string[] {
  if (typeof value === "string") return rawReferencesIn(value).flatMap(referencePaths);
  if (Array.isArray(value)) return value.flatMap(referencesIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(referencesIn);
  return [];
}

/** Every reference inside a value as written, its transforms with it ("item.value | base64"). */
export function rawReferencesIn(value: unknown): string[] {
  if (typeof value === "string") return [...value.matchAll(REFERENCE)].map((m) => (m[1] ?? "").trim());
  if (Array.isArray(value)) return value.flatMap(rawReferencesIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(rawReferencesIn);
  return [];
}

/** The literal addresses in a reads field (text without references): a string or a list of them, with where each is. */
function literalUrls(value: unknown): [string, string][] {
  const values = Array.isArray(value) ? value.map((v, i): [string, unknown] => [`[${i}]`, v]) : [["", value] as [string, unknown]];
  return values.filter((entry): entry is [string, string] => typeof entry[1] === "string" && referencesIn(entry[1]).length === 0);
}

function referencePath(wholeReference: string): string {
  return (WHOLE_REFERENCE.exec(wholeReference)?.[1] ?? "").trim();
}

/**
 * M50: the pipeline's slots: its `needs`, and those its steps use without them (a credential, or a database's for
 * db.query's connection; a setting is text). Each used as what it is: {{cred:…}} a credential, {{setting.…}} text. A
 * slot its App declares is the App's (each install fills it), not the pipeline's.
 */
function collectNeeds(definition: PipelineDefinition, app: AppDefinition | undefined, errors: CompileIssue[]): Needs {
  const own: Needs = { ...(definition.needs ?? {}) };
  const shared: Needs = app?.needs ?? {};
  const declared = (slot: string): Need | undefined =>
    Object.hasOwn(own, slot) ? own[slot] : Object.hasOwn(shared, slot) ? shared[slot] : undefined;
  definition.steps.forEach((step, index) => {
    // M50-T7: an email step's `account` written as a name is an email slot (an account's id comes from data: {{…}}).
    // M50-T8: a calendar step's is a google slot, allowing the calendar.
    const kind = Object.hasOwn(ACCOUNT_STEPS, step.type) ? ACCOUNT_STEPS[step.type] : undefined;
    const account = kind ? step.with.account : undefined;
    // M50-T16: email.fetch's "topics" is the mailboxes the user's topics read, not a slot.
    if (account === "topics" && step.type !== "email.fetch")
      errors.push({ path: `steps[${index}].with.account`, message: `only email.fetch reads "topics" (the mailboxes your topics read)` });
    else if (kind && typeof account === "string" && account !== "topics" && !account.includes("{{")) {
      const need = declared(account);
      const at = `steps[${index}].with.account`;
      const what = kind === "email" ? "an email account" : "a Google account";
      if (!SLOT_NAME.test(account))
        errors.push({ path: at, message: `"${account}" isn't a slot name: lowercase letters, digits, _ and -` });
      else if (!need) own[account] = kind === "email" ? { kind: "email" } : { kind: "google", uses: ["calendar"] };
      else if (need.kind !== kind) errors.push({ path: at, message: `"${account}" is ${KIND_NAMES[need.kind]}, not ${what}` });
      else if (need.kind === "google" && need.uses && !need.uses.includes("calendar"))
        errors.push({ path: at, message: `"${account}" is a Google account for ${need.uses.join(", ")}: add calendar to its uses` });
    }
    for (const [field, value] of Object.entries(step.with)) {
      const text = JSON.stringify(value ?? null);
      const at = `steps[${index}].with.${field}`;
      for (const [, slot] of text.matchAll(CRED_REFERENCE)) {
        const database = step.type === "db.query" && field === "connection";
        const need = declared(slot);
        // For the host the step goes to, when it is written: only a credential allowed there fits.
        const url = typeof step.with.url === "string" && !step.with.url.includes("{{") ? step.with.url : undefined;
        const host = url ? /^https?:\/\/([^/:?#]+)/i.exec(url)?.[1]?.toLowerCase() : undefined;
        if (!need) own[slot] = database ? { kind: "credential", type: "database" } : { kind: "credential", ...(host ? { for: host } : {}) };
        else if (need.kind === "email" || need.kind === "google")
          errors.push({ path: at, message: `"${slot}" is ${KIND_NAMES[need.kind]}: a step's \`account\`` });
        else if (need.kind !== "credential")
          errors.push({ path: at, message: `"${slot}" is a setting (text), not a credential: {{setting.${slot}}}` });
        else if (database && need.type && need.type !== "database")
          errors.push({ path: at, message: `"${slot}" is a ${need.type} credential; db.query's connection is a database` });
      }
      for (const [, slot] of text.matchAll(SETTING_REFERENCE)) {
        const need = declared(slot);
        if (!need) own[slot] = { kind: "text" };
        else if (need.kind === "email" || need.kind === "google")
          errors.push({ path: at, message: `"${slot}" is ${KIND_NAMES[need.kind]}: a step's \`account\`` });
        else if (need.kind !== "text") errors.push({ path: at, message: `"${slot}" is a credential, not a setting: {{cred:${slot}}}` });
      }
    }
  });
  return own;
}

const KIND_NAMES: Record<Need["kind"], string> = {
  credential: "a credential",
  text: "a setting",
  email: "an email account",
  google: "a Google account",
};

/** The part of a value an issue's path points to (undefined: a key that isn't there). */
function valueAt(value: unknown, path: PropertyKey[]): unknown {
  let at = value;
  for (const key of path) at = at !== null && typeof at === "object" ? (at as Record<PropertyKey, unknown>)[key] : undefined;
  return at;
}

function formatPath(path: PropertyKey[]): string {
  return path.map((segment, i) => (typeof segment === "number" ? `[${segment}]` : `${i ? "." : ""}${String(segment)}`)).join("");
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

/** M52: the input fields of a step that take an encrypted field's value. */
export function sealedFields(definition: StepDefinition): readonly string[] {
  return [...(definition.acceptsSealed ?? []), ...(definition.keepsSealed ?? [])];
}
