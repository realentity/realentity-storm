import {
  addField,
  addType,
  controlFaces,
  controlOf,
  controlsFor,
  titleSchema,
  ENTITY_FIELD,
  FIELD_KINDS,
  removeField,
  removeType,
  renameField,
  renameType,
  setField,
  setAppProperty,
  APP_CATEGORY_MAX,
  setTypeProperty,
  titleFromAcronym,
  TYPE_NAME,
  VIEW_ICONS,
  type AppIssue,
  type EntityField,
  type FieldControl,
  type ViewIcon,
} from "@realentity/storm-shared";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { looseStateTitle, looseTypeTitle, text, type LooseApp, type LooseType } from "../lib/loose-app";
import { newPart } from "../lib/naming";
import { NOTHING_SAVED, ownTitle, type SavedParts } from "../lib/saved-parts";
import { HELP } from "../lib/help";
import { VIEW_ICON } from "../lib/view";
import { Issues } from "./AppIssues";
import { Help } from "./Help";

/** M74-T2c1: an App's title: one line, at most 60 characters. */
const APP_TITLE = titleSchema(60);

/** A change to the App's YAML, made by one of the designer's edits. */
export type DesignerEdit = (source: string) => string;

/** M65: what a list holds, as the designer's choice says; "" any values. */
function listOf(value: string): "ref" | "text" | undefined {
  return value === "ref" || value === "text" ? value : undefined;
}

const KEY_KINDS = new Set(["text", "url", "email", "number"]);

/**
 * M35-T2: an App's types as tables, a row per field: every change an edit of the YAML. What its pipelines would lose is
 * in the check, before Save. M74-T4c: a saved type or field is renamed by its title; its acronym is shown, and changes
 * (made where the App uses it) only while the App isn't saved with it.
 */
export function TypesDesigner({
  app,
  issues,
  onLine,
  onEdit,
  editable,
  saved = NOTHING_SAVED,
  marked,
}: Readonly<{
  app: LooseApp;
  issues: AppIssue[];
  onLine: (line: number) => void;
  onEdit: (edit: DesignerEdit, note?: string) => void;
  /** False while the YAML has errors: they are fixed on the YAML tab first. */
  editable: boolean;
  /** M74-T4c: what the saved App has: their acronyms never change. */
  saved?: SavedParts;
  /** M38-T5: what the builder's proposal changed: type names and "Type.field". */
  marked?: Set<string>;
}>) {
  const [newType, setNewType] = useState("");
  // M74-T4b2: a new type named as people read it; its acronym made from that.
  const adding = newPart(newType, app.types.map(([t]) => t));
  return (
    <div className="card-body d-flex flex-column gap-4" data-testid="types-tab">
      {!editable && <div className="alert alert-warning mb-0">The YAML has errors: fix them on the YAML tab to change the types here.</div>}
      {app.types.length === 0 && (
        <div className="text-center text-secondary py-3" data-testid="no-types">
          <p className="mb-2">No types yet. A type is one kind of thing the App keeps (a Job, a Bill), with its fields.</p>
          {editable && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onEdit((s) => addType(s, "item"))}
              data-testid="add-first-type"
            >
              <IconPlus size={16} className="me-1" />
              Add a type
            </button>
          )}
        </div>
      )}
      {app.types.map(([name, type]) => (
        <TypeTable
          key={name}
          name={name}
          type={type}
          issues={issues.filter((i) => i.path === `types.${name}` || i.path.startsWith(`types.${name}.`))}
          onLine={onLine}
          onEdit={onEdit}
          editable={editable}
          saved={saved}
          marked={marked}
          typeNames={app.types.map(([t, def]) => [t, looseTypeTitle(t, def)] as const)}
          fieldsOf={(t) => app.types.find(([n]) => n === t)?.[1].fields.map(([f]) => f) ?? []}
          uses={app.uses}
        />
      ))}
      {editable && (
        <form
          className="d-flex gap-2 align-items-center"
          onSubmit={(e) => {
            e.preventDefault();
            if (!("key" in adding)) return;
            const { key, title } = adding;
            onEdit((s) => (title ? setTypeProperty(addType(s, key), key, "title", title) : addType(s, key)));
            setNewType("");
          }}
        >
          <input
            className="form-control w-auto"
            placeholder="New type, e.g. Job offer"
            value={newType}
            onChange={(e) => setNewType(e.target.value)}
            aria-label="New type's name"
            title={HELP.newType}
            data-testid="new-type-name"
          />
          <button type="submit" className="btn" disabled={!("key" in adding)} data-testid="add-type-row">
            <IconPlus size={16} className="me-1" />
            Add a type
          </button>
          <span className="text-secondary small" data-testid="new-type-key">
            {"key" in adding ? (
              <>
                as <code>{adding.key}</code>
              </>
            ) : (
              adding.problem
            )}
          </span>
        </form>
      )}
    </div>
  );
}

function TypeTable({
  name,
  type,
  issues,
  onLine,
  onEdit,
  editable,
  saved,
  marked,
  typeNames,
  fieldsOf,
  uses,
}: Readonly<{
  name: string;
  type: LooseType;
  /** M55: the App's types, a ref's to pick from: acronym and title. */
  typeNames: (readonly [string, string])[];
  /** M76-T5: a type's fields, a select's to show or hold. */
  fieldsOf: (type: string) => string[];
  /** M66: another App's types it reads: a ref may point at one. */
  uses: string[];
  issues: AppIssue[];
  onLine: (line: number) => void;
  onEdit: (edit: DesignerEdit, note?: string) => void;
  editable: boolean;
  saved: SavedParts;
  marked?: Set<string>;
}>) {
  const fieldNames = type.fields.map(([f]) => f);
  const textFields = type.fields.filter(([, def]) => def.type === "text").map(([f]) => f);
  const [newField, setNewField] = useState("");
  const [newKind, setNewKind] = useState<string>("text");
  // M74-T4b2: a new field named as people read it; its acronym made from that, what was typed its label.
  const addingField = newPart(newField, fieldNames);
  const addNewField = () => {
    if (!("key" in addingField)) return;
    const { key, title } = addingField;
    onEdit((s) => (title ? setField(addField(s, name, key, newKind), name, key, { label: title }) : addField(s, name, key, newKind)));
    setNewField("");
  };
  const fieldIssues = (field: string) =>
    issues.filter((i) => i.path === `types.${name}.fields.${field}` || i.path.startsWith(`types.${name}.fields.${field}.`));
  const typeIssues = issues.filter((i) => !i.path.startsWith(`types.${name}.fields.`));
  return (
    <div data-testid="designer-type" data-type-name={name}>
      {marked?.has(name) && (
        <div className="badge bg-azure-lt text-azure mb-2" data-testid="builder-mark">
          {looseTypeTitle(name, type)} changed by the builder
        </div>
      )}
      <div className="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <CommitInput
          value={text(type.title)}
          className="form-control fw-bold w-auto"
          placeholder={titleFromAcronym(name)}
          onCommit={(v) => onEdit((s) => setTypeProperty(s, name, "title", ownTitle(v, titleFromAcronym(name))))}
          disabled={!editable}
          ariaLabel={`${name}'s title`}
          help={HELP.typeTitle}
          testId="type-title"
        />
        <CommitInput
          value={name}
          className="form-control form-control-sm font-monospace w-auto"
          valid={(v) => TYPE_NAME.test(v)}
          onCommit={(to) => onEdit((s) => renameType(s, name, to))}
          disabled={!editable || saved.types.has(name)}
          ariaLabel={`${name}'s name`}
          help={saved.types.has(name) ? HELP.typeNameSaved : HELP.typeName}
          testId="type-name"
        />
        <label className="form-check form-switch mb-0 ms-2">
          <input
            type="checkbox"
            className="form-check-input"
            checked={type.mine === true}
            disabled={!editable}
            onChange={(e) => onEdit((s) => setTypeProperty(s, name, "mine", e.target.checked))}
            title={HELP.typeMine}
            data-testid="type-mine"
          />
          <span className="form-check-label">
            Mine <Help text={HELP.typeMine} />
          </span>
        </label>
        <span className="text-secondary small ms-3">
          Key <Help text={HELP.typeKey} />
        </span>
        <select
          className="form-select form-select-sm w-auto"
          value={text(type.key)}
          disabled={!editable}
          onChange={(e) => onEdit((s) => setTypeProperty(s, name, "key", e.target.value))}
          aria-label={`${name}'s key`}
          title={HELP.typeKey}
          data-testid="type-key"
        >
          {!fieldNames.includes(text(type.key)) && <option value={text(type.key)}>{text(type.key) || "…"}</option>}
          {type.fields
            .filter(([, def]) => KEY_KINDS.has(text(def.type)))
            .map(([f]) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
        </select>
        <span className="text-secondary small">
          Named by <Help text={HELP.typeTitleField} />
        </span>
        <select
          className="form-select form-select-sm w-auto"
          value={text(type.titleField)}
          disabled={!editable}
          onChange={(e) => onEdit((s) => setTypeProperty(s, name, "titleField", e.target.value || undefined))}
          aria-label={`${name}'s title field`}
          title={HELP.typeTitleField}
          data-testid="type-title-field"
        >
          <option value="">the key</option>
          {fieldNames.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
        {editable && (
          <button
            type="button"
            className="btn btn-ghost-danger btn-sm ms-auto"
            onClick={() => window.confirm(`Remove ${name} and its pages?`) && onEdit((s) => removeType(s, name))}
            data-testid="remove-type"
          >
            <IconTrash size={16} className="me-1" />
            Remove
          </button>
        )}
      </div>
      <CommitInput
        value={text(type.description)}
        className="form-control form-control-sm mb-2"
        placeholder="What it is, in a sentence"
        onCommit={(v) => onEdit((s) => setTypeProperty(s, name, "description", v || undefined))}
        disabled={!editable}
        help={HELP.typeDescription}
        ariaLabel={`${name}'s description`}
      />
      <Issues issues={typeIssues} onLine={onLine} />
      <div className="table-responsive">
        <table className="table table-sm table-vcenter mb-0">
          <thead>
            <tr>
              <th>
                Field <Help text={HELP.fieldName} />
              </th>
              <th>
                Kind <Help text={HELP.fieldKind} />
              </th>
              <th>
                Label <Help text={HELP.fieldLabel} />
              </th>
              <th>
                Required <Help text={HELP.fieldRequired} />
              </th>
              <th>
                Mine <Help text={HELP.fieldMine} />
              </th>
              <th>
                Control <Help text={HELP.fieldControl} />
              </th>
              <th />
              <th />
            </tr>
          </thead>
          <tbody>
            {type.fields.map(([field, def]) => {
              const own = fieldIssues(field);
              return (
                <tr
                  key={field}
                  data-testid="field-row"
                  data-field-name={field}
                  data-marked={marked?.has(`${name}.${field}`) || undefined}
                  className={own.length > 0 ? "table-danger" : marked?.has(`${name}.${field}`) ? "table-info" : undefined}
                  title={marked?.has(`${name}.${field}`) ? "Changed by the builder" : undefined}
                >
                  <td>
                    <CommitInput
                      value={field}
                      className="form-control form-control-sm font-monospace"
                      valid={(v) => ENTITY_FIELD.test(v)}
                      onCommit={(to) => onEdit((s) => renameField(s, name, field, to))}
                      disabled={!editable || saved.fields.has(`${name}.${field}`)}
                      ariaLabel={`${name}.${field}'s name`}
                      help={saved.fields.has(`${name}.${field}`) ? HELP.fieldNameSaved : HELP.fieldName}
                      testId="field-name"
                    />
                    {own.map((i) => (
                      <div key={i.path + i.message} className="small text-danger">
                        {i.message}
                        {i.line !== undefined && (
                          <button type="button" className="btn btn-link btn-sm p-0 ms-1 align-baseline" onClick={() => onLine(i.line!)}>
                            line {i.line}
                          </button>
                        )}
                      </div>
                    ))}
                  </td>
                  <td>
                    <select
                      className="form-select form-select-sm"
                      value={text(def.type)}
                      disabled={!editable}
                      onChange={(e) => onEdit((s) => setField(s, name, field, { type: e.target.value }))}
                      aria-label={`${name}.${field}'s kind`}
                      title={HELP.fieldKind}
                      data-testid="field-kind"
                    >
                      {!(FIELD_KINDS as readonly string[]).includes(text(def.type)) && (
                        <option value={text(def.type)}>{text(def.type) || "…"}</option>
                      )}
                      {FIELD_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <CommitInput
                      value={text(def.label)}
                      className="form-control form-control-sm"
                      placeholder={titleFromAcronym(field)}
                      onCommit={(v) => onEdit((s) => setField(s, name, field, { label: ownTitle(v, titleFromAcronym(field)) }))}
                      disabled={!editable}
                      help={HELP.fieldLabel}
                      ariaLabel={`${name}.${field}'s label`}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      className="form-check-input"
                      checked={def.required === true}
                      disabled={!editable}
                      onChange={(e) => onEdit((s) => setField(s, name, field, { required: e.target.checked }))}
                      aria-label={`${name}.${field} required`}
                      title={HELP.fieldRequired}
                      data-testid="field-required"
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      className="form-check-input"
                      checked={def.mine === true}
                      disabled={!editable || type.mine === true}
                      onChange={(e) => onEdit((s) => setField(s, name, field, { mine: e.target.checked }))}
                      aria-label={`${name}.${field} mine`}
                      title={HELP.fieldMine}
                      data-testid="field-mine"
                    />
                  </td>
                  <td>
                    <ControlPicker
                      label={`${name}.${field}`}
                      def={def}
                      editable={editable}
                      typeNames={typeNames}
                      fieldsOf={fieldsOf}
                      set={(control) => onEdit((s) => setField(s, name, field, { control }))}
                    />
                  </td>
                  <td>
                    {def.type === "enum" && (
                      <CommitInput
                        value={Array.isArray(def.values) ? def.values.map(String).join(", ") : ""}
                        className="form-control form-control-sm"
                        placeholder="one, two"
                        onCommit={(v) =>
                          onEdit((s) =>
                            setField(s, name, field, {
                              values: v
                                .split(",")
                                .map((x) => x.trim())
                                .filter(Boolean),
                            }),
                          )
                        }
                        disabled={!editable}
                        ariaLabel={`${name}.${field}'s values`}
                        help={HELP.fieldValues}
                        testId="field-values"
                      />
                    )}
                    {def.type === "money" && (
                      <select
                        className="form-select form-select-sm"
                        value={text(def.currency)}
                        disabled={!editable}
                        onChange={(e) => onEdit((s) => setField(s, name, field, { currency: e.target.value || undefined }))}
                        aria-label={`${name}.${field}'s currency`}
                        title={HELP.fieldCurrency}
                        data-testid="field-currency"
                      >
                        <option value="">no currency field</option>
                        {def.currency !== undefined && !textFields.includes(text(def.currency)) && (
                          <option value={text(def.currency)}>{text(def.currency)}</option>
                        )}
                        {textFields.map((f) => (
                          <option key={f} value={f}>
                            currency in {f}
                          </option>
                        ))}
                      </select>
                    )}
                    {def.type === "list" && (
                      <select
                        className="form-select form-select-sm"
                        value={text(def.of)}
                        disabled={!editable}
                        onChange={(e) => onEdit((s) => setField(s, name, field, { of: listOf(e.target.value) }))}
                        aria-label={`${name}.${field} holds`}
                        title={HELP.fieldListOf}
                        data-testid="field-list-of"
                      >
                        <option value="">any values</option>
                        <option value="text">text (tags)</option>
                        <option value="ref">entities (refs)</option>
                      </select>
                    )}
                    {def.type === "list" && def.of === "text" && (
                      <div className="mt-1">
                        <CommitInput
                          value={Array.isArray(def.values) ? def.values.map(String).join(", ") : ""}
                          className="form-control form-control-sm"
                          placeholder="any values"
                          onCommit={(v) =>
                            onEdit((s) =>
                              setField(s, name, field, {
                                values: v
                                  .split(",")
                                  .map((x) => x.trim())
                                  .filter(Boolean),
                              }),
                            )
                          }
                          disabled={!editable}
                          ariaLabel={`${name}.${field}'s values`}
                          help={HELP.fieldListValues}
                          testId="field-list-values"
                        />
                      </div>
                    )}
                    {def.type === "list" && def.of === "text" && (
                      <div className="d-flex gap-3 mt-1">
                        <label className="form-check form-check-inline mb-0 me-0">
                          <input
                            type="checkbox"
                            title={HELP.fieldUnique}
                            className="form-check-input"
                            checked={def.unique !== false}
                            disabled={!editable}
                            onChange={(e) => onEdit((s) => setField(s, name, field, { unique: e.target.checked }))}
                            aria-label={`${name}.${field} unique`}
                            data-testid="field-unique"
                          />
                          <span className="form-check-label">unique</span>
                        </label>
                        <label className="form-check form-check-inline mb-0 me-0">
                          <input
                            type="checkbox"
                            title={HELP.fieldCaseSensitive}
                            className="form-check-input"
                            checked={def.caseSensitive === true}
                            disabled={!editable}
                            onChange={(e) => onEdit((s) => setField(s, name, field, { caseSensitive: e.target.checked }))}
                            aria-label={`${name}.${field} case-sensitive`}
                            data-testid="field-case-sensitive"
                          />
                          <span className="form-check-label">case-sensitive</span>
                        </label>
                      </div>
                    )}
                    {(def.type === "ref" || (def.type === "list" && def.of === "ref")) && (
                      <select
                        className="form-select form-select-sm"
                        value={text(def.to)}
                        disabled={!editable}
                        onChange={(e) => onEdit((s) => setField(s, name, field, { to: e.target.value || undefined }))}
                        aria-label={`${name}.${field} points at`}
                        title={HELP.fieldRef}
                        data-testid="field-ref"
                      >
                        <option value="">points at…</option>
                        {typeNames.map(([t, title]) => (
                          <option key={t} value={t}>
                            a {title}
                          </option>
                        ))}
                        {uses.map((u) => (
                          <option key={`use:${u}`} value={u}>
                            a {titleFromAcronym(u)} (from another App)
                          </option>
                        ))}
                      </select>
                    )}
                    {(def.type === "text" || def.type === "longtext") && field !== text(type.key) && field !== text(type.titleField) && (
                      <label className="form-check form-check-inline mb-0">
                        <input
                          type="checkbox"
                          title={HELP.fieldEncrypted}
                          className="form-check-input"
                          checked={def.encrypted === true}
                          disabled={!editable}
                          onChange={(e) => onEdit((s) => setField(s, name, field, { encrypted: e.target.checked }))}
                          aria-label={`${name}.${field} encrypted`}
                          data-testid="field-encrypted"
                        />
                        <span className="form-check-label">encrypted</span>
                      </label>
                    )}
                  </td>
                  <td className="text-end">
                    {editable && (
                      <button
                        type="button"
                        className="btn btn-ghost-danger btn-icon btn-sm"
                        title={`Remove ${field}`}
                        aria-label={`Remove ${name}.${field}`}
                        onClick={() => onEdit((s) => removeField(s, name, field))}
                        data-testid="remove-field"
                      >
                        <IconTrash size={16} />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {type.stages && (
              <tr className="text-secondary">
                <td>
                  <code>{text(type.stages.field)}</code>
                </td>
                <td colSpan={6}>its stage: {type.stages.states.map((s) => looseStateTitle(type, s)).join(", ")} (on the Stages tab)</td>
              </tr>
            )}
            {editable && (
              <tr>
                <td>
                  <input
                    className="form-control form-control-sm font-monospace"
                    placeholder="New field, e.g. Due date"
                    value={newField}
                    onChange={(e) => setNewField(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") addNewField();
                    }}
                    aria-label={`New field of ${name}`}
                    title={HELP.newField}
                    data-testid="new-field-name"
                  />
                </td>
                <td>
                  <select
                    className="form-select form-select-sm"
                    value={newKind}
                    onChange={(e) => setNewKind(e.target.value)}
                    aria-label="New field's kind"
                    title={HELP.newFieldKind}
                    data-testid="new-field-kind"
                  >
                    {FIELD_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </td>
                <td colSpan={5}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!("key" in addingField)}
                    onClick={addNewField}
                    data-testid="add-field"
                  >
                    <IconPlus size={16} className="me-1" />
                    Add a field
                  </button>
                  <span className="text-secondary small ms-2" data-testid="new-field-key">
                    {"key" in addingField ? (
                      <>
                        as <code>{addingField.key}</code>
                      </>
                    ) : (
                      addingField.problem
                    )}
                  </span>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** The App's name, icon and description, above the tabs; each labelled, with what it is for (M38-T3). */
/**
 * M76-T5: a field's control: its kind's default or one of the controls its kind has, with how it is then read,
 * entered and filtered. A select's choices: a ref's type's data items (a text field's: of the type picked, holding
 * one of its fields), each shown by its title or the field picked; its `where` and `sort` are written in the YAML.
 */
function ControlPicker({
  label,
  def,
  editable,
  typeNames,
  fieldsOf,
  set,
}: Readonly<{
  label: string;
  def: Record<string, unknown>;
  editable: boolean;
  typeNames: (readonly [string, string])[];
  fieldsOf: (type: string) => string[];
  set: (control: FieldControl | null) => void;
}>) {
  const field = def as unknown as EntityField;
  const options = controlsFor(field);
  if (options.length === 0) return <span className="text-secondary small">—</span>;
  const current = controlOf(field);
  const select = typeof def.control === "object" && def.control !== null ? ((def.control as { select?: Record<string, unknown> }).select ?? {}) : null;
  const onText = def.type === "text";
  const from = onText ? text(select?.from) : text(def.to);
  const setSelect = (patch: Record<string, unknown>) => {
    const next = Object.fromEntries(Object.entries({ ...select, ...patch }).filter(([, v]) => v !== undefined && v !== ""));
    set({ select: next } as FieldControl);
  };
  const pick = (value: string) => {
    if (value === "") return set(null);
    if (value === "select") return set({ select: onText ? { from: typeNames[0]?.[0] } : {} } as FieldControl);
    set(value as FieldControl);
  };
  const faces = controlFaces(field);
  const fields = from ? fieldsOf(from) : [];
  return (
    <div className="d-flex flex-column gap-1" style={{ minWidth: "11rem" }}>
      <select
        className="form-select form-select-sm"
        value={current ?? ""}
        disabled={!editable}
        onChange={(e) => pick(e.target.value)}
        aria-label={`${label}'s control`}
        title={HELP.fieldControl}
        data-testid="field-control"
      >
        <option value="">its default</option>
        {options.map((c) => (
          <option key={c} value={c} disabled={c === "select" && onText && typeNames.length === 0}>
            {c}
          </option>
        ))}
      </select>
      {select && onText && (
        <select
          className="form-select form-select-sm"
          value={from}
          disabled={!editable}
          onChange={(e) => setSelect({ from: e.target.value, value: undefined, display: undefined, where: undefined, sort: undefined })}
          aria-label={`${label}'s choices from`}
          title={HELP.fieldControlFrom}
          data-testid="field-control-from"
        >
          {typeNames.map(([t, title]) => (
            <option key={t} value={t}>
              of a {title}
            </option>
          ))}
        </select>
      )}
      {select && onText && (
        <select
          className="form-select form-select-sm"
          value={text(select.value)}
          disabled={!editable}
          onChange={(e) => setSelect({ value: e.target.value })}
          aria-label={`${label}'s choice holds`}
          title={HELP.fieldControlValue}
          data-testid="field-control-value"
        >
          <option value="">holding its key</option>
          {fields.map((f) => (
            <option key={f} value={f}>
              holding its {f}
            </option>
          ))}
        </select>
      )}
      {select && (
        <select
          className="form-select form-select-sm"
          value={text(select.display)}
          disabled={!editable}
          onChange={(e) => setSelect({ display: e.target.value })}
          aria-label={`${label}'s choice shows`}
          title={HELP.fieldControlDisplay}
          data-testid="field-control-display"
        >
          <option value="">shown by its title</option>
          {fields.map((f) => (
            <option key={f} value={f}>
              shown by its {f}
            </option>
          ))}
        </select>
      )}
      <span className="text-secondary small" data-testid="field-control-faces">
        read as {faces.read} · entered with {faces.enter} · filtered by {faces.filter}
      </span>
    </div>
  );
}

export function AppProperties({
  app,
  icon,
  description,
  category,
  categories,
  onEdit,
  editable,
}: Readonly<{
  app: LooseApp;
  icon: string;
  description: string;
  /** Row 54: its category, and those the user's Apps have, offered as they type. */
  category: string;
  categories: string[];
  onEdit: (edit: DesignerEdit) => void;
  editable: boolean;
}>) {
  return (
    <div className="card-body border-bottom" data-testid="app-properties">
      <div className="row g-2 align-items-end">
        <div className="col-auto">
          <label className="form-label small text-secondary mb-1">
            Title <Help text={HELP.appName} />
          </label>
          <CommitInput
            value={app.title ?? ""}
            className="form-control fw-bold"
            valid={(v) => APP_TITLE.safeParse(v).success}
            onCommit={(v) => onEdit((s) => setAppProperty(s, "title", v))}
            disabled={!editable}
            ariaLabel="The App's title"
            help={HELP.appName}
            testId="app-name"
          />
        </div>
        <div className="col-auto">
          <label className="form-label small text-secondary mb-1">
            Icon <Help text={HELP.appIcon} />
          </label>
          <IconPicker value={icon} onPick={(i) => onEdit((s) => setAppProperty(s, "icon", i))} disabled={!editable} />
        </div>
        <div className="col">
          <label className="form-label small text-secondary mb-1">
            Description <Help text={HELP.appDescription} />
          </label>
          <CommitInput
            value={description}
            placeholder="What it keeps, in a sentence"
            onCommit={(v) => onEdit((s) => setAppProperty(s, "description", v))}
            disabled={!editable}
            ariaLabel="The App's description"
            help={HELP.appDescription}
            testId="app-description"
          />
        </div>
        {/* Row 54: a word or a few: narrow, so the description keeps the room. */}
        <div className="col-auto" style={{ width: "11rem" }}>
          <label className="form-label small text-secondary mb-1">
            Category <Help text={HELP.appCategory} />
          </label>
          <CommitInput
            value={category}
            placeholder="Other"
            valid={(v) => v.length <= APP_CATEGORY_MAX}
            onCommit={(v) => onEdit((s) => setAppProperty(s, "category", v))}
            disabled={!editable}
            ariaLabel="The App's category"
            help={HELP.appCategory}
            list="app-categories"
            testId="app-category"
          />
          <datalist id="app-categories">
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </div>
      </div>
      <div className="small text-secondary mt-1">
        The description is shown on the App&apos;s page, and the builder reads it when it proposes changes. The category is the group it is
        shown in on the Apps page.
      </div>
    </div>
  );
}

/** M38-T3: the App's icon picked by how it looks, from a grid. */
function IconPicker({ value, onPick, disabled }: Readonly<{ value: string; onPick: (icon: string) => void; disabled: boolean }>) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const Current = VIEW_ICON[value as ViewIcon] ?? VIEW_ICON.list;
  return (
    <div className="position-relative" ref={box}>
      <button
        type="button"
        className="btn d-flex align-items-center gap-2"
        disabled={disabled}
        onClick={() => setOpen(!open)}
        title={HELP.appIcon}
        aria-label={`The App's icon: ${value}`}
        aria-expanded={open}
        data-testid="app-icon"
      >
        <Current size={20} />
        <span className="small text-secondary">{value}</span>
      </button>
      {open && (
        <div className="card shadow position-absolute mt-1 p-2" style={{ zIndex: 20, width: 292 }} data-testid="icon-grid">
          <div className="d-flex flex-wrap gap-1">
            {VIEW_ICONS.map((name) => {
              const Icon = VIEW_ICON[name];
              return (
                <button
                  key={name}
                  type="button"
                  className={`btn btn-icon ${name === value ? "btn-primary" : "btn-ghost-secondary"}`}
                  title={name}
                  aria-label={name}
                  onClick={() => {
                    onPick(name);
                    setOpen(false);
                  }}
                  data-testid="icon-option"
                  data-icon={name}
                >
                  <Icon size={20} />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A text the designer writes into the YAML when the user is done with it (Enter, or leaving the box), not at every
 * key: a rename halfway through would rename the pages to half a name. Escape puts back what was there.
 */
export function CommitInput({
  value,
  onCommit,
  valid = () => true,
  className,
  placeholder,
  disabled,
  ariaLabel,
  testId,
  help,
  list,
}: Readonly<{
  value: string;
  onCommit: (value: string) => void;
  valid?: (value: string) => boolean;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel: string;
  testId?: string;
  /** M38-T3: what it is for, as its tooltip. */
  help?: string;
  /** Row 54: the id of a datalist of values it offers. */
  list?: string;
}>) {
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  useEffect(() => setDraft(value), [value]);
  const ok = valid(draft.trim());
  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    const next = draft.trim();
    if (next === value) return;
    if (!ok) {
      setDraft(value);
      return;
    }
    onCommit(next);
  };
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") e.currentTarget.blur();
    if (e.key === "Escape") {
      cancelled.current = true;
      setDraft(value);
      e.currentTarget.blur();
    }
  };
  return (
    <input
      className={`${className ?? "form-control"} ${ok ? "" : "is-invalid"}`}
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={keys}
      aria-label={ariaLabel}
      title={help}
      list={list}
      data-testid={testId}
    />
  );
}
