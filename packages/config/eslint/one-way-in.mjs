// @ts-check
import { readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * M74-T1b, one way in (notes: everything by id §6b): Storm's resources are read and written only through their
 * resolvers (`packages/db/src/resources`), by a StormSignature or a StormLookup, so nothing loads one by a title or
 * writes one by a field that can change. This rule refuses a query of a resource's table anywhere else, and raw SQL,
 * which could reach them unseen.
 *
 * The queries there were when it came are allowed file by file and table by table (`one-way-in.allowed.json`); each
 * M74 task moves its resource behind its resolver and takes its files out. An allowance a file no longer uses is
 * reported too, so the list only shrinks. Tests (they set up and look at the database) are not checked.
 */

/** The Prisma models that hold a Storm resource, or what one is made of (versions, items, files). */
export const RESOURCE_TABLES = [
  "app",
  "appVersion",
  "appUse",
  "appFile",
  "appType",
  "appField",
  "appState",
  "pipeline",
  "pipelineVersion",
  "dataEntity",
  "collection",
  "dataPoint",
  "topic",
  "topicSource",
  "topicFact",
  "topicPassage",
  "recipe",
  "recipeVersion",
  "document",
  "documentFile",
  "credential",
  "emailAccount",
  "googleAccount",
  "example",
  // M81: access tokens, their grants and their log: only through `accessTokens`.
  "accessToken",
  "accessGrant",
  "accessLogEntry",
  "accessRefusal",
];

/** A query of a model: what reads or writes its rows. */
export const QUERY_METHODS = [
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
  "count",
  "aggregate",
  "groupBy",
];

/** Raw SQL, counted as the table "raw". */
export const RAW_METHODS = ["$queryRaw", "$queryRawUnsafe", "$executeRaw", "$executeRawUnsafe"];

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** @returns {Record<string, string[]>} */
function readAllowed() {
  return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "one-way-in.allowed.json"), "utf8"));
}

/** The file as the allowance names it: from the repository's root, with `/`. */
export function repoPath(filename) {
  return relative(ROOT, filename).split(sep).join("/");
}

/** Where queries of the resource tables belong, and the tests, which aren't checked. */
export function exempt(path) {
  return (
    path.startsWith("packages/db/src/resources/") ||
    /(^|\/)test\//.test(path) ||
    /[.-]spec\.ts$/.test(path) ||
    path.startsWith("packages/db/prisma/")
  );
}

/** @param {import("estree").Node} node */
function nameOf(node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "PrivateIdentifier") return node.name;
  return null;
}

/** @type {import("eslint").Rule.RuleModule} */
export const oneWayIn = {
  meta: {
    type: "problem",
    docs: { description: "Storm's resources only through their resolvers, by signature or lookup (M74)" },
    schema: [{ type: "object", properties: { allowed: { type: "object" } }, additionalProperties: false }],
    messages: {
      query:
        "`{{table}}.{{method}}` outside the resolvers: Storm's resources are read and written through their resolvers (packages/db/src/resources), by StormSignature or StormLookup (M74, one way in).",
      raw: "Raw SQL (`{{method}}`) outside the resolvers: it could reach Storm's resources unseen (M74, one way in).",
      stale: "This file no longer queries `{{table}}`: take it out of packages/config/eslint/one-way-in.allowed.json.",
    },
  },
  create(context) {
    const path = repoPath(context.filename);
    if (exempt(path)) return {};
    /** @type {Record<string, string[]>} */
    const allowed = context.options[0]?.allowed ?? readAllowed();
    const allowedHere = new Set(Object.entries(allowed).flatMap(([table, files]) => (files.includes(path) ? [table] : [])));
    const used = new Set();

    /** @param {import("estree").Node} callee @param {import("estree").Node} node */
    function check(callee, node) {
      if (callee.type !== "MemberExpression" || callee.computed) return;
      const method = nameOf(callee.property);
      if (method === null) return;
      if (RAW_METHODS.includes(method)) {
        used.add("raw");
        if (!allowedHere.has("raw")) context.report({ node, messageId: "raw", data: { method } });
        return;
      }
      if (!QUERY_METHODS.includes(method)) return;
      const model = callee.object;
      if (model.type !== "MemberExpression" || model.computed) return;
      const table = nameOf(model.property);
      if (table === null || !RESOURCE_TABLES.includes(table)) return;
      used.add(table);
      if (!allowedHere.has(table)) context.report({ node, messageId: "query", data: { table, method } });
    }

    return {
      CallExpression(node) {
        check(node.callee, node);
      },
      TaggedTemplateExpression(node) {
        check(node.tag, node);
      },
      "Program:exit"(node) {
        for (const table of allowedHere) if (!used.has(table)) context.report({ node, messageId: "stale", data: { table } });
      },
    };
  },
};

export const stormPlugin = { meta: { name: "storm" }, rules: { "one-way-in": oneWayIn } };
