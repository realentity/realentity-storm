import { pageText } from "./http-steps";

type Node = Record<string, unknown>;

/** A page's machine-readable data (M78-T1), any schema.org type: nothing here knows one. */
export interface PageData {
  title: string | null;
  /** Its JSON-LD nodes: the top-level ones, @graph's, and a node's mainEntity, each with what it holds. */
  data: Node[];
  /** Its <meta> values by property or name, and its itemprop values (lowercase names, the first of each). */
  meta: Record<string, string>;
  /** How many of `meta` came from itemprop (microdata). */
  itemprops: number;
}

const LD_JSON = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
/** Control characters some sites leave raw inside their JSON-LD strings. */
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}]+`, "g");
const SCHEMA = /^https?:\/\/schema\.org\//i;

export function pageDataOf(html: string): PageData {
  const data: Node[] = [];
  for (const [, block] of html.matchAll(LD_JSON)) {
    try {
      collect(JSON.parse(block.trim().replace(CONTROL, " ")), data);
    } catch {
      // A block that isn't JSON: the others may still hold data.
    }
  }
  const { meta, itemprops } = metaOf(html);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return { title: (title ? pageText(title) : "") || meta["og:title"] || null, data, meta, itemprops };
}

/** Whether a page holds data (of `types`, when given): a JSON-LD node, or (with no types) a microdata value. */
export function holdsData(page: PageData, types?: readonly string[]): boolean {
  if (!types?.length) return page.data.length > 0 || page.itemprops > 0;
  return page.data.some((node) => [node.type].flat().some((type) => typeof type === "string" && types.includes(type)));
}

function collect(value: unknown, nodes: Node[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collect(entry, nodes);
    return;
  }
  if (!isObject(value)) return;
  const graph = value["@graph"];
  if (value["@type"] !== undefined) nodes.push(normalized(value) as Node);
  collect(graph, nodes);
  if (isObject(value.mainEntity) && value.mainEntity["@type"] !== undefined) nodes.push(normalized(value.mainEntity) as Node);
}

/**
 * schema.org as an expression reads it: `@type` as `type` (its last segment, a list when there are several), `@id` as
 * `id`, an enumeration's address as its name (https://schema.org/InStock → InStock), `@context` and `@graph` left out.
 */
function normalized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalized);
  if (typeof value === "string") return SCHEMA.test(value) ? value.replace(SCHEMA, "") : value;
  if (!isObject(value)) return value;
  const node: Node = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "@context" || key === "@graph") continue;
    if (key === "@type") {
      const types = [entry].flat().map((type) => (typeof type === "string" ? type.split(/[/#]/).pop()! : type));
      node.type = types.length === 1 ? types[0] : types;
    } else if (key === "@id") node.id = entry;
    else node[key] = normalized(entry);
  }
  return node;
}

/** <meta property|name content>, and itemprop's content or href (meta, link, span, div). */
function metaOf(html: string): { meta: Record<string, string>; itemprops: number } {
  const meta: Record<string, string> = {};
  let itemprops = 0;
  for (const [tag] of html.matchAll(/<(?:meta|span|div|link)\b[^>]*>/gi)) {
    const attrs = new Map<string, string>();
    for (const [, name, , double, single] of tag.matchAll(/([a-z][\w:-]*)\s*=\s*("([^"]*)"|'([^']*)')/gi)) attrs.set(name.toLowerCase(), double ?? single ?? "");
    const itemprop = attrs.get("itemprop");
    const key = (attrs.get("property") ?? attrs.get("name") ?? itemprop)?.toLowerCase();
    const value = attrs.get("content") ?? attrs.get("href");
    if (!key || value === undefined || Object.hasOwn(meta, key)) continue;
    meta[key] = pageText(value);
    if (itemprop !== undefined && key === itemprop.toLowerCase()) itemprops++;
  }
  return { meta, itemprops };
}

function isObject(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
