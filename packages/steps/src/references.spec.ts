import { exampleYaml } from "@realentity/storm-shared/example-files";
import { entityTypeInfo } from "./entity-types";
import {
  AppDefinitionSchema,
  checkEntity,
  fieldApplies,
  fieldValue,
  listPageOf,
  readAppSource,
  viewPageOf,
} from "@realentity/storm-shared";
import { join } from "node:path";

const app = (types: object, pages: object[] = []) => ({ title: "Lockbox", types, pages });
const issues = (definition: object) => {
  const result = AppDefinitionSchema.safeParse(definition);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

const PROJECT = { mine: true, key: "name", fields: { name: { type: "text", required: true } } };
const ENTRY = {
  mine: true,
  key: "id",
  titleField: "name",
  fields: {
    id: { type: "text", auto: true },
    name: { type: "text", required: true, help: "As GitHub will have it" },
    project: { type: "ref", to: "project", required: true },
    kind: { type: "enum", values: ["variable", "secret"] },
  },
};

// M55-U1: references between an App's types, related lists, field help
describe("references (M55)", () => {
  it("takes a ref to a type of the App, filtered by, listed on that type's page", () => {
    const definition = AppDefinitionSchema.parse(
      app({ project: PROJECT, entry: ENTRY }, [
        { list: "entry", filters: ["project", "kind"] },
        { view: "project", related: [{ type: "entry", by: "project", columns: ["name", "kind"], filters: ["kind"], add: true }] },
      ]),
    );
    expect(listPageOf(definition, "entry").filters.map((f) => [f.field, f.ref ?? null])).toEqual([
      ["project", "project"],
      ["kind", null],
    ]);
    const [related] = viewPageOf(definition, "project").related;
    expect(related).toMatchObject({
      type: "entry",
      by: "project",
      title: "name",
      create: expect.arrayContaining([expect.objectContaining({ field: "project", ref: "project" })]) as unknown,
    });
    expect(related.create!.find((f) => f.field === "name")?.help).toBe("As GitHub will have it");
  });

  it("refuses a ref without its type, to a type that isn't there, and `to` on another kind", () => {
    expect(
      issues(
        app({
          project: PROJECT,
          entry: {
            ...ENTRY,
            fields: {
              ...ENTRY.fields,
              project: { type: "ref" },
              other: { type: "ref", to: "nope" },
              note: { type: "text", to: "project" },
            },
          },
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        "types.entry.fields.project.to: a ref says which type it points at: to: project",
        "types.entry.fields.note.to: only a ref (or a list of: ref) points at a type",
        'types.entry.fields.other.to: there is no type "nope" (types: project, entry)',
      ]),
    );
  });

  it("refuses a related list by a field that isn't a ref to the page's type, or added where it can't be", () => {
    expect(
      issues(
        app(
          { project: PROJECT, entry: ENTRY, log: { key: "id", fields: { id: { type: "text" }, project: { type: "ref", to: "project" } } } },
          [
            {
              view: "project",
              related: [
                { type: "entry", by: "kind" },
                { type: "nope", by: "project" },
                { type: "log", by: "project", add: true },
              ],
            },
          ],
        ),
      ),
    ).toEqual([
      "pages.0.related.0.by: entry.kind isn't a ref to project",
      'pages.0.related.1.type: there is no type "nope"',
      "pages.0.related.2.add: log isn't added by hand (a type of mine, or add: true on its list)",
    ]);
  });
});

const PATH = {
  mine: true,
  key: "id",
  titleField: "name",
  fields: {
    id: { type: "text", auto: true },
    project: { type: "ref", to: "project", required: true },
    name: { type: "text", required: true },
  },
};
const ENTRY2 = {
  ...ENTRY,
  fields: {
    ...ENTRY.fields,
    path: { type: "ref", to: "path", match: "project", required: true },
    value: { type: "longtext", when: { kind: "variable" } },
    secret: { type: "longtext", encrypted: true, required: true, when: { kind: "secret" } },
  },
};
const BUNDLE = {
  mine: true,
  key: "name",
  fields: {
    name: { type: "text", required: true },
    project: { type: "ref", to: "project", required: true },
    paths: { type: "list", of: "ref", to: "path", match: "project", required: true },
  },
};

// M56-U1: a ref matching another field, a list of refs, a field shown by others, Add presets, groups
describe("matching refs, lists of refs, when, Add presets and groups (M56)", () => {
  it("resolves them for the form and the related list", () => {
    const definition = AppDefinitionSchema.parse(
      app({ project: PROJECT, path: PATH, entry: ENTRY2, bundle: BUNDLE }, [
        {
          view: "project",
          related: [
            {
              type: "entry",
              by: "project",
              group: "path",
              filters: ["kind"],
              add: [
                { label: "Add variable", set: { kind: "variable" } },
                { label: "Add secret", set: { kind: "secret" } },
              ],
            },
            { type: "bundle", by: "project", add: true },
          ],
        },
      ]),
    );
    const [entries, bundles] = viewPageOf(definition, "project").related;
    expect(entries.adds).toEqual([
      { label: "Add variable", set: { kind: "variable" } },
      { label: "Add secret", set: { kind: "secret" } },
    ]);
    expect(entries.group).toEqual({ field: "path", label: "Path", values: null, ref: "path", match: "project" });
    const fields = Object.fromEntries(entries.create!.map((f) => [f.field, f]));
    expect(fields.path).toMatchObject({ ref: "path", match: "project" });
    expect(fields.secret).toMatchObject({ when: { kind: "secret" }, encrypted: true });
    expect(bundles.adds).toEqual([{ label: "Add", set: {} }]);
    expect(bundles.create!.find((f) => f.field === "paths")).toMatchObject({ kind: "list", ref: "path", match: "project" });
  });

  it("shows a field while the others are as its when says, and requires it only then", () => {
    const definition = AppDefinitionSchema.parse(app({ project: PROJECT, path: PATH, entry: ENTRY2 }));
    const secret = definition.types.entry.fields.secret;
    expect(fieldApplies(secret, { kind: "secret" })).toBe(true);
    expect(fieldApplies(secret, { kind: "variable" })).toBe(false);
    expect(fieldApplies(definition.types.entry.fields.name, {})).toBe(true);
    const variable = checkEntity(definition.types.entry, { id: "a", name: "LOG", kind: "variable", project: "Acme", path: "p1" });
    expect(variable.rejected).toBe(false);
    expect(checkEntity(definition.types.entry, { id: "a", name: "DB", kind: "secret", project: "Acme", path: "p1" }).problems).toContain(
      "secret is missing",
    );
  });

  it("keeps a list of refs as keys, each once, in order", () => {
    expect(fieldValue({ type: "list", of: "ref", to: "path", required: false, mine: false }, ["b", "a", "b", " c "])).toEqual({
      ok: true,
      value: ["b", "a", "c"],
    });
    expect(fieldValue({ type: "list", of: "ref", to: "path", required: false, mine: false }, ["a", ""]).ok).toBe(false);
  });

  it("refuses a match, an of, a when and a related list's add or group that can't be", () => {
    expect(
      issues(
        app(
          {
            project: PROJECT,
            other: { key: "id", fields: { id: { type: "text" } } },
            path: { ...PATH, fields: { ...PATH.fields, project: { type: "ref", to: "other" } } },
            entry: {
              ...ENTRY2,
              fields: {
                ...ENTRY2.fields,
                note: { type: "text", match: "project" },
                tags: { type: "text", of: "ref" },
                self: { type: "ref", to: "path", match: "self" },
                by_text: { type: "ref", to: "path", match: "name" },
                shown: { type: "text", when: { name: "x" } },
                odd: { type: "text", when: { kind: "maybe" } },
              },
            },
          },
          [
            {
              view: "project",
              related: [{ type: "entry", by: "project", group: "name", add: [{ label: "Add", set: { kind: "maybe", project: "x" } }] }],
            },
          ],
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        "types.entry.fields.note.match: only a ref picks among the ones that match",
        "types.entry.fields.tags.of: only a list holds refs: type: list, of: ref",
        "types.entry.fields.self.match: a ref matches another field of its type",
        'types.entry.fields.by_text.match: "name" isn\'t a ref field of this type',
        'types.entry.fields.shown.when.name: a field shows by an enum or a yes/no field: "name" is text',
        "types.entry.fields.odd.when.kind: \"maybe\" isn't one of kind's values (variable, secret)",
        "types.entry.fields.path.match: path.project isn't a ref to project as entry.project is",
        "pages.0.related.0.add.0.set.kind: entry.kind isn't one of variable, secret",
        "pages.0.related.0.add.0.set.project: project is set to this project already",
        'pages.0.related.0.group: a related list groups by an enum or a ref field: "name" is text',
      ]),
    );
  });

  it("is what Lockbox is built with", () => {
    const lockbox = readAppSource(exampleYaml("apps/lockbox.yaml"));
    const entries = viewPageOf(lockbox, "project").related.find((r) => r.type === "entry")!;
    expect(entries.group?.ref).toBe("path");
    expect(entries.adds.map((a) => a.label)).toEqual(["Add variable", "Add secret"]);
    const bundle = lockbox.types.bundle.fields;
    expect(fieldApplies(bundle.visibility, { destination: "organization" })).toBe(true);
    expect(fieldApplies(bundle.repository, { destination: "organization" })).toBe(false);
    // M57: an owner's token is a credential for GitHub; the App needs none of its own.
    expect(lockbox.types.github_owner.fields.token).toMatchObject({ type: "credential", for: "api.github.com" });
    expect(bundle.owner).toMatchObject({ type: "ref", to: "github_owner" });
    expect(lockbox.needs).toBeUndefined();
  });
});

// M57-U1: a credential field: one of the user's credentials for a host, only on a type of mine
describe("credential fields (M57)", () => {
  const OWNER = {
    mine: true,
    key: "name",
    fields: { name: { type: "text", required: true }, token: { type: "credential", for: "api.github.com", required: true } },
  };

  it("takes one for a host on a type of mine, kept as its id, a handle to pipelines", () => {
    const definition = AppDefinitionSchema.parse(app({ owner: OWNER }));
    const [, token] = listPageOf(definition, "owner").create!;
    expect(token).toMatchObject({ field: "token", kind: "credential", for: "api.github.com" });
    const id = "0b7e3c2a-1f4d-4c1e-9a7b-2d5e6f708192";
    expect(fieldValue(definition.types.owner.fields.token, id.toUpperCase())).toEqual({ ok: true, value: id });
    expect(fieldValue(definition.types.owner.fields.token, "github").ok).toBe(false);
    expect(entityTypeInfo(definition.types.owner)).toMatchObject({ fields: { token: { kind: "sealed" } } });
  });

  it("refuses one without its host, on a type pipelines write, naming the entity, or a host on another kind", () => {
    expect(
      issues(
        app({
          owner: {
            ...OWNER,
            titleField: "token",
            fields: { ...OWNER.fields, token: { type: "credential" }, site: { type: "text", for: "example.com" } },
          },
          log: { key: "id", fields: { id: { type: "text" }, token: { type: "credential", for: "api.github.com" } } },
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        "types.owner.fields.token.for: a credential says the host it is for: for: api.github.com",
        "types.owner.fields.token: a credential doesn't name the data item",
        "types.owner.fields.site.for: only a credential is for a host",
        "types.log.fields.token: a credential is only on a type of mine: pipelines never write which one it is",
      ]),
    );
  });
});
