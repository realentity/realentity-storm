import { FORMAT_PARTS } from "./design.service";
import { CONDITION_OPS, PUBLIC_ITEMS_LIMIT_MAX, PublicItemValuesSchema } from "@realentity/storm-shared";
import { z } from "zod";

/**
 * M81-T2: the public API described as OpenAPI 3.1, for clients and code generators (`GET /api/v1/openapi.json`). The
 * request bodies come from the shared zod schemas the routes check them with; the answers are described here.
 */
export function openApiDocument(version: string): Record<string, unknown> {
  const values = z.toJSONSchema(PublicItemValuesSchema, { io: "input" });
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: object) => ({ content: { "application/json": { schema } } });
  const answer = (description: string, schema?: object) => (schema ? { description, ...json(schema) } : { description });
  /** M82: an answer that is text. */
  const text = { type: "object", properties: { text: { type: "string" } } };
  const errors = {
    "400": answer("What was sent isn't valid: the message says what"),
    "401": answer("No access token, or not one Storm takes (wrong, expired, revoked)"),
    "403": answer("Seen, but the token lacks a right this needs (changeMine, or read on a ref's type)"),
    "404": answer("Not there, or not in the token's grants: the two look the same"),
    "429": answer("Too many calls: wait a little"),
  };
  const app = { name: "app", in: "path", required: true, description: "The App's id or acronym", schema: { type: "string" } };
  const type = { name: "type", in: "path", required: true, description: "The type's id or acronym", schema: { type: "string" } };
  const key = { name: "key", in: "path", required: true, description: "The item's key", schema: { type: "string" } };
  const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
  const str = { type: "string" };
  const grant = {
    type: "object",
    properties: {
      appId: str,
      typeId: nullable(str),
      read: { type: "boolean" },
      write: { type: "boolean" },
      changeMine: { type: "boolean" },
      run: { type: "boolean" },
      appName: str,
      typeTitle: nullable(str),
    },
  };
  const item = {
    type: "object",
    properties: { key: str, values: { type: "object", additionalProperties: true }, stage: nullable(str), firstSeenAt: str, lastSeenAt: str },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Storm's public API",
      version,
      description:
        "An App's data items, for programs, scripts and MCP clients, with an access token from Settings → Access tokens. " +
        "A token reaches only what its grants name: per App and type, read, write and changeMine as separate rights.",
    },
    servers: [{ url: "/api/v1" }],
    security: [{ token: [] }],
    components: {
      securitySchemes: { token: { type: "http", scheme: "bearer", description: "Authorization: Bearer storm_…" } },
      schemas: {
        Token: { type: "object", properties: { name: str, prefix: str, expiresAt: nullable(str), design: { type: "boolean" }, grants: { type: "array", items: grant } } },
        App: {
          type: "object",
          properties: {
            appId: str,
            acronym: str,
            name: str,
            run: { type: "boolean" },
            types: { type: "array", items: { type: "object", properties: { typeId: str, acronym: str, title: str } } },
          },
        },
        Type: {
          type: "object",
          properties: {
            typeId: str,
            acronym: str,
            title: str,
            key: str,
            mine: { type: "boolean" },
            addedByHand: { type: "boolean" },
            stages: nullable({ type: "object", properties: { field: str, initial: str, states: { type: "array", items: str } } }),
            fields: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: str,
                  label: nullable(str),
                  type: str,
                  required: { type: "boolean" },
                  mine: { type: "boolean" },
                  values: nullable({ type: "array", items: str }),
                  to: nullable(str),
                },
              },
            },
            rights: { type: "object", properties: { read: { type: "boolean" }, write: { type: "boolean" }, changeMine: { type: "boolean" } } },
          },
        },
        Item: item,
        Items: { type: "object", properties: { items: { type: "array", items: item }, total: { type: "integer" }, offset: { type: "integer" }, limit: { type: "integer" } } },
        Values: values,
        Run: {
          type: "object",
          properties: {
            runId: str,
            pipelineId: str,
            pipeline: str,
            status: { type: "string", enum: ["QUEUED", "RUNNING", "WAITING_FOR_USER", "DONE", "FAILED", "ABORTED"] },
            step: nullable(str),
            waitingForApproval: { type: "boolean" },
            summary: nullable(str),
            startedAt: str,
            finishedAt: nullable(str),
          },
        },
      },
    },
    paths: {
      "/token": { get: { summary: "What this token may do", responses: { "200": answer("The token", ref("Token")), "401": errors["401"] } } },
      "/apps": { get: { summary: "The Apps the token's grants name", responses: { "200": answer("The Apps", { type: "array", items: ref("App") }), "401": errors["401"] } } },
      "/apps/{app}/types": {
        get: { summary: "An App's types the token sees, with their fields", parameters: [app], responses: { "200": answer("The types", { type: "array", items: ref("Type") }), ...errors } },
      },
      "/apps/{app}/types/{type}/items": {
        get: {
          summary: "A type's items: filtered, sorted, a page at a time (needs read)",
          parameters: [
            app,
            type,
            { name: "where", in: "query", description: `A JSON array of { field, op, value }; op one of ${CONDITION_OPS.join(", ")}`, schema: str },
            { name: "sort", in: "query", description: "A field, - first for descending; or @firstSeen, @lastSeen", schema: str },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: PUBLIC_ITEMS_LIMIT_MAX, default: 100 } },
            { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
          ],
          responses: { "200": answer("A page of items", ref("Items")), ...errors },
        },
        post: {
          summary: "Adds an item (needs write; fields of mine need changeMine)",
          parameters: [app, type],
          requestBody: { required: true, ...json(ref("Values")) },
          responses: { "201": answer("The item, or only its key when the token doesn't read the type", ref("Item")), "409": answer("It is there already, or the type isn't added to by hand"), ...errors },
        },
      },
      "/apps/{app}/pipelines/{pipeline}/runs": {
        post: {
          summary: "Starts a pipeline as its Run button does (needs run): its gates still wait for approval in Storm",
          parameters: [app, { name: "pipeline", in: "path", required: true, description: "The pipeline's id or acronym", schema: str }],
          responses: { "202": answer("Queued", ref("Run")), ...errors },
        },
      },
      "/runs/{runId}": {
        get: {
          summary: "A run this token started",
          parameters: [{ name: "runId", in: "path", required: true, schema: str }],
          responses: { "200": answer("The run", ref("Run")), ...errors },
        },
      },
      // M82-T2: with the Design right (else 404): Storm's steps, formats, rules and examples, for designing an App file.
      "/design/steps": { get: { summary: "Every step in one line (needs Design)", responses: { "200": answer("The steps", text), ...errors } } },
      "/design/steps/{type}": {
        get: { summary: "One step whole (needs Design)", parameters: [{ name: "type", in: "path", required: true, schema: str }], responses: { "200": answer("The step", text), ...errors } },
      },
      "/design/formats": {
        get: {
          summary: "The parts of Storm's formats (needs Design)",
          responses: { "200": answer("The parts", { type: "object", properties: { parts: { type: "array", items: { type: "object", properties: { part: str, about: str } } } } }), ...errors },
        },
      },
      "/design/formats/{part}": {
        get: {
          summary: "One part of the formats whole (needs Design)",
          parameters: [{ name: "part", in: "path", required: true, schema: { type: "string", enum: [...FORMAT_PARTS] } }],
          responses: { "200": answer("The part", { type: "object", properties: { part: str, text: str } }), ...errors },
        },
      },
      "/design/check": {
        post: {
          summary: "An App file checked as Import YAML would take it, nothing saved (needs Design)",
          requestBody: {
            required: true,
            ...json({ type: "object", required: ["text"], properties: { text: str, mode: { type: "string", enum: ["update", "copy"] }, acronym: str } }),
          },
          responses: { "200": answer("What Import would do: ok, errors, items, broken, outside", { type: "object" }), ...errors },
        },
      },
      "/design/guide": { get: { summary: "Storm's rules for Apps and pipelines (needs Design)", responses: { "200": answer("The rules", text), ...errors } } },
      "/design/examples": { get: { summary: "The example Apps (needs Design)", responses: { "200": answer("The examples", text), ...errors } } },
      "/design/examples/{id}": {
        get: {
          summary: "One example App's file (needs Design)",
          parameters: [{ name: "id", in: "path", required: true, schema: str }],
          responses: { "200": answer("The file", { type: "object", properties: { id: str, text: str } }), ...errors },
        },
      },
      "/apps/{app}/types/{type}/items/{key}": {
        get: { summary: "One item (needs read)", parameters: [app, type, key], responses: { "200": answer("The item", ref("Item")), ...errors } },
        patch: {
          summary: "Changes an item's fields: a missing one stays, null clears it (needs write)",
          parameters: [app, type, key],
          requestBody: { required: true, ...json(ref("Values")) },
          responses: { "200": answer("The item, or only its key", ref("Item")), ...errors },
        },
        delete: {
          summary: "Deletes an item, as its page does (needs write)",
          parameters: [app, type, key, { name: "force", in: "query", description: "true: although others point at it", schema: { type: "boolean" } }],
          responses: { "204": answer("Deleted"), "409": answer("Others point at it: send force=true to delete it anyway"), ...errors },
        },
      },
    },
  };
}
