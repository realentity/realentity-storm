import {
  fieldColumn,
  fieldLabel,
  mapItems,
  mapPathTo,
  mapToIssues,
  typeTitle,
  whyNotMapped,
  type AppDefinition,
  type DataType,
  type ViewRow,
} from "@realentity/storm-shared";
import { IconArrowsRightLeft, IconChevronLeft, IconChevronRight, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { toast } from "react-toastify";
import { pastedItems } from "../lib/map-to";
import { CommitInput } from "./TypesDesigner";
import { Modal } from "./ui";
import { ViewValue } from "./ViewParts";

/**
 * M75-T2: on a data.mapTo card, "Map onto" its type: the mapper, once the step names a type of the pipeline's App.
 */
export function MapOnto({
  app,
  with: input,
  onFields,
  tried,
  sample,
  onSample,
  editable,
  opened = false,
}: Readonly<{
  app: AppDefinition | null;
  with: Record<string, unknown>;
  onFields: (fields: Record<string, string>) => void;
  tried: unknown[] | null;
  sample: string;
  onSample: (text: string) => void;
  editable: boolean;
  /** M75-T5: open at first (a proposal's "Open its mapper" links the editor with ?map=<step>). */
  opened?: boolean;
}>) {
  const [open, setOpen] = useState(opened);
  const typeName = typeof input.type === "string" ? input.type : "";
  const type = app && Object.hasOwn(app.types, typeName) ? app.types[typeName] : undefined;
  const fields = input.fields !== null && typeof input.fields === "object" && !Array.isArray(input.fields) ? (input.fields as Record<string, unknown>) : {};
  const mapped = Object.keys(fields).length;
  return (
    <div className="d-flex align-items-center gap-2 mb-3" data-testid="map-onto-box">
      <button type="button" className="btn btn-sm" disabled={!type} onClick={() => setOpen(true)} data-testid="map-onto">
        <IconArrowsRightLeft size={16} className="me-1" />
        {type ? `Map onto ${typeTitle(type, typeName)}` : "Map onto its type"}
      </button>
      <span className="small text-secondary">
        {type ? `${mapped} of ${Object.keys(type.fields).length} fields mapped` : "Pick one of the App's types first."}
      </span>
      {open && type && (
        <MapToMapper
          typeName={typeName}
          type={type}
          fields={fields}
          onFields={onFields}
          tried={tried}
          sample={sample}
          onSample={onSample}
          editable={editable}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/** Rows of the preview shown, and of the items left out. */
const SHOWN = 20;

/**
 * M75-T2: a `data.mapTo` card's mapper, "Map onto" its type: on the left, the type's fields, each with its path; on the
 * right, a sample item as a tree, where a value clicked is the path of the field picked; under them, the sample's items
 * as the type's pages show them (each field by its control), the ones left out with why. It writes `fields`, as the
 * cards write `with`: the YAML stays the truth.
 */
export function MapToMapper({
  typeName,
  type,
  fields,
  onFields,
  tried,
  sample,
  onSample,
  editable,
  onClose,
}: Readonly<{
  typeName: string;
  type: DataType;
  /** The step's `fields`, as the YAML has them. */
  fields: Record<string, unknown>;
  onFields: (fields: Record<string, string>) => void;
  /** What its `items` names in the last "Try up to here"; null: no try reached it. */
  tried: unknown[] | null;
  /** The JSON pasted as its sample (the browser's only). */
  sample: string;
  onSample: (text: string) => void;
  editable: boolean;
  onClose: () => void;
}>) {
  const names = Object.keys(type.fields);
  const mappable = names.filter((n) => whyNotMapped(type, n) === null);
  const paths = Object.fromEntries(Object.entries(fields).filter((e): e is [string, string] => typeof e[1] === "string"));
  const issues = mapToIssues(type, typeName, fields);
  const [target, setTarget] = useState<string | null>(() => mappable.find((n) => paths[n] === undefined) ?? mappable[0] ?? null);
  const [from, setFrom] = useState<"tried" | "pasted">(tried ? "tried" : "pasted");
  const [at, setAt] = useState(0);

  const pasted = pastedItems(sample);
  const items = from === "tried" ? (tried ?? []) : typeof pasted === "string" ? [] : pasted;
  const shownAt = Math.min(at, Math.max(items.length - 1, 0));
  const item = items[shownAt];

  /** Each field's path in the type's order, the ones the YAML has that aren't its fields kept after them. */
  const write = (name: string, path: string | null) => {
    const next: Record<string, string> = {};
    for (const n of [...names, ...Object.keys(paths).filter((p) => !names.includes(p))]) {
      const value = n === name ? path : paths[n];
      if (value) next[n] = value;
    }
    onFields(next);
  };
  const pick = (place: (string | number)[]) => {
    if (!target || !editable) return;
    const path = mapPathTo(place, type.fields[target].type === "list");
    if (!path) return toast.warning("No path says where that is: a key with a dot or a bracket, or a list in a list");
    write(target, path);
    const after = [...mappable.slice(mappable.indexOf(target) + 1), ...mappable];
    setTarget(after.find((n) => n !== target && paths[n] === undefined) ?? target);
  };

  // The preview: the sample mapped by the fields that have no problem.
  const usable = Object.fromEntries(Object.entries(paths).filter(([n]) => !issues.some((i) => i.field === n)));
  const mapped = mapItems(type, usable, items);
  const shownFields = names.filter((n) => usable[n] !== undefined);
  const mappedAt = new Map(Object.entries(paths).map(([n, p]) => [p, n]));

  return (
    <Modal
      title={
        <span className="d-flex align-items-center gap-2">
          <IconArrowsRightLeft size={18} />
          Map onto {typeTitle(type, typeName)}
        </span>
      }
      size="xl"
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose} data-testid="mapper-done">
          Done
        </button>
      }
    >
      <div className="d-flex flex-column gap-3" data-testid="mapper">
        <div className="small text-secondary">
          For each field of {typeTitle(type, typeName)}, where its value is in an item. Pick a field, then click its value in the
          sample. A field left out stays as it was when an item is saved again.
        </div>
        {issues
          .filter((i) => i.field === "")
          .map((i) => (
            <div key={i.message} className="alert alert-danger mb-0">
              {i.message}
            </div>
          ))}
        <div className="row g-3">
          <div className="col-lg-6">
            <table className="table table-sm table-vcenter mb-0" data-testid="mapper-fields">
              <tbody>
                {names.map((name) => {
                  const field = type.fields[name];
                  const why = whyNotMapped(type, name);
                  const own = issues.filter((i) => i.field === name);
                  const key = name === type.key;
                  return (
                    <tr
                      key={name}
                      className={target === name ? "table-active" : undefined}
                      data-testid="mapper-field"
                      data-field={name}
                      onClick={() => why === null && setTarget(name)}
                    >
                      <td className="w-25">
                        <div className={why ? "text-secondary" : "fw-medium"}>{fieldLabel(type, name)}</div>
                        <div className="small text-secondary">
                          {field.type === "list" ? `list of ${field.of ?? "text"}` : field.type}
                          {key && <span className="badge bg-azure-lt ms-1">key</span>}
                          {!key && field.required && <span className="badge bg-orange-lt ms-1">required</span>}
                        </div>
                      </td>
                      <td>
                        {why ? (
                          <span className="small text-secondary">{why}</span>
                        ) : (
                          <div className="d-flex align-items-center gap-1">
                            <CommitInput
                              value={paths[name] ?? ""}
                              className="form-control form-control-sm font-monospace"
                              placeholder={key && field.auto ? "Storm makes it" : "not mapped"}
                              onCommit={(v) => write(name, v === "" ? null : v)}
                              disabled={!editable}
                              ariaLabel={`The path of ${name}`}
                              testId={`mapper-path-${name}`}
                            />
                            {paths[name] !== undefined && editable && (
                              <button
                                type="button"
                                className="btn btn-icon btn-sm btn-ghost-secondary"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  write(name, null);
                                }}
                                aria-label={`Don't map ${name}`}
                              >
                                <IconX size={14} />
                              </button>
                            )}
                          </div>
                        )}
                        {own.map((i) => (
                          <div key={i.message} className="text-danger small" data-testid="mapper-issue">
                            {i.message}
                          </div>
                        ))}
                      </td>
                    </tr>
                  );
                })}
                {Object.keys(paths)
                  .filter((n) => !names.includes(n))
                  .map((n) => (
                    <tr key={n} data-testid="mapper-field" data-field={n}>
                      <td className="text-danger">{n}</td>
                      <td>
                        <div className="d-flex align-items-center gap-1">
                          <code className="small">{paths[n]}</code>
                          {editable && (
                            <button type="button" className="btn btn-icon btn-sm btn-ghost-secondary" onClick={() => write(n, null)} aria-label={`Don't map ${n}`}>
                              <IconX size={14} />
                            </button>
                          )}
                        </div>
                        {issues
                          .filter((i) => i.field === n)
                          .map((i) => (
                            <div key={i.message} className="text-danger small" data-testid="mapper-issue">
                              {i.message}
                            </div>
                          ))}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <div className="col-lg-6 d-flex flex-column gap-2">
            <div className="btn-group btn-group-sm w-auto align-self-start" role="group" aria-label="The sample">
              <button
                type="button"
                className={`btn ${from === "tried" ? "btn-primary" : ""}`}
                disabled={!tried}
                onClick={() => setFrom("tried")}
                title={tried ? undefined : "Try the pipeline up to the step before it to sample what it gives"}
                data-testid="mapper-from-tried"
              >
                From the last try{tried ? ` (${tried.length})` : ""}
              </button>
              <button type="button" className={`btn ${from === "pasted" ? "btn-primary" : ""}`} onClick={() => setFrom("pasted")} data-testid="mapper-from-pasted">
                Pasted
              </button>
            </div>
            {from === "pasted" && (
              <>
                <textarea
                  className="form-control font-monospace small"
                  rows={4}
                  value={sample}
                  onChange={(e) => onSample(e.target.value)}
                  placeholder='An item or a list of them, as JSON: [{"id": 7, "issuer": {"legalName": "Power Co"}}]'
                  aria-label="The sample, as JSON"
                  data-testid="mapper-sample"
                />
                {typeof pasted === "string" && <div className="text-danger small">The sample {pasted}</div>}
              </>
            )}
            <div className="small text-secondary">Kept in this browser only, never saved.</div>
            {items.length > 0 && (
              <div className="d-flex align-items-center gap-2 small">
                <button type="button" className="btn btn-icon btn-sm" disabled={shownAt === 0} onClick={() => setAt(shownAt - 1)} aria-label="The item before">
                  <IconChevronLeft size={14} />
                </button>
                <span data-testid="mapper-item">
                  Item {shownAt + 1} of {items.length}
                </span>
                <button
                  type="button"
                  className="btn btn-icon btn-sm"
                  disabled={shownAt >= items.length - 1}
                  onClick={() => setAt(shownAt + 1)}
                  aria-label="The item after"
                >
                  <IconChevronRight size={14} />
                </button>
                {target && <span className="ms-auto text-secondary">A value clicked: {fieldLabel(type, target)}</span>}
              </div>
            )}
            <div className="border rounded p-2 small font-monospace" style={{ maxHeight: 360, overflow: "auto" }} data-testid="mapper-tree">
              {items.length === 0 ? (
                <span className="text-secondary">No sample yet.</span>
              ) : (
                <Tree value={item} place={[]} onPick={pick} mappedAt={mappedAt} />
              )}
            </div>
          </div>
        </div>
        <Preview type={type} typeName={typeName} fields={shownFields} mapped={mapped} count={items.length} />
      </div>
    </Modal>
  );
}

/** A value of the sample as a tree: each key and element, a value clicked is its place. */
function Tree({
  value,
  place,
  onPick,
  mappedAt,
}: Readonly<{ value: unknown; place: (string | number)[]; onPick: (place: (string | number)[]) => void; mappedAt: Map<string, string> }>) {
  const entries: [string | number, unknown][] = Array.isArray(value)
    ? value.slice(0, SHOWN).map((v, i) => [i, v])
    : value !== null && typeof value === "object"
      ? Object.entries(value)
      : [];
  return (
    <ul className="list-unstyled mb-0 ps-3">
      {entries.map(([key, child]) => {
        const here = [...place, key];
        const nested = child !== null && typeof child === "object";
        const marks = [mapPathTo(here, false), mapPathTo(here, true)].flatMap((p) => (p && mappedAt.has(p) ? [mappedAt.get(p)!] : []));
        return (
          <li key={String(key)}>
            <button
              type="button"
              className="btn btn-link btn-sm p-0 font-monospace text-reset"
              onClick={() => onPick(here)}
              data-testid="mapper-node"
              data-place={mapPathTo(here, false) ?? undefined}
            >
              <span className="text-secondary">{typeof key === "number" ? `[${key}]` : key}:</span>{" "}
              {nested ? (
                <span className="text-secondary">{Array.isArray(child) ? `list of ${child.length}` : "{…}"}</span>
              ) : (
                <span>{short(child)}</span>
              )}
            </button>
            {[...new Set(marks)].map((m) => (
              <span key={m} className="badge bg-green-lt ms-1">
                {m}
              </span>
            ))}
            {nested && <Tree value={child} place={here} onPick={onPick} mappedAt={mappedAt} />}
          </li>
        );
      })}
      {Array.isArray(value) && value.length > SHOWN && <li className="text-secondary">… {value.length - SHOWN} more</li>}
    </ul>
  );
}

function short(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** The sample's items as the type's pages show them; the ones left out with why; the paths none of them has. */
function Preview({
  type,
  typeName,
  fields,
  mapped,
  count,
}: Readonly<{ type: DataType; typeName: string; fields: string[]; mapped: ReturnType<typeof mapItems>; count: number }>) {
  if (count === 0) return null;
  const columns = fields.map((f) => fieldColumn(type, f));
  const row = (value: Record<string, unknown>, i: number): ViewRow => ({
    key: String(i),
    value,
    marks: {},
    firstSeenAt: "",
    lastSeenAt: "",
    removedAt: null,
  });
  return (
    <div className="d-flex flex-column gap-2" data-testid="mapper-preview">
      <div className="small text-secondary" data-testid="mapper-count">
        {mapped.items.length} of {count} items as {typeTitle(type, typeName)}
        {mapped.invalid.length > 0 && `, ${mapped.invalid.length} left out`}.
      </div>
      {mapped.absent.length > 0 && (
        <div className="alert alert-danger mb-0" data-testid="mapper-absent">
          None of the items has {mapped.absent.join(", ")}: the step would fail.
        </div>
      )}
      {mapped.items.length > 0 && columns.length > 0 && (
        <div className="table-responsive border rounded">
          <table className="table table-sm table-vcenter card-table mb-0">
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.field}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {mapped.items.slice(0, SHOWN).map((value, i) => (
                <tr key={i} data-testid="mapper-row">
                  {columns.map((c) => (
                    <td key={c.field}>
                      <ViewValue row={row(value, i)} column={c} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {mapped.invalid.length > 0 && (
        <ul className="small mb-0" data-testid="mapper-invalid">
          {mapped.invalid.slice(0, SHOWN).map((left) => (
            <li key={left.index}>
              Item {left.index + 1}
              {left.key ? ` (${left.key})` : ""}: {left.problems.join("; ")}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
