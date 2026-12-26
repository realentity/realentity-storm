import { type DataFieldView, type DataPipelineView, type DataTypeView } from "@realentity/storm-shared";
import { Fragment } from "react";
import { Link } from "react-router-dom";
import { fieldKind, fieldMarks } from "../lib/data-fields";

/** A type's fields, one badge each: its name, its kind under its name on hover. */
export function FieldBadges({ fields }: { fields: DataFieldView[] }) {
  return (
    <div className="d-flex flex-wrap gap-1">
      {fields.map((f) => (
        <span
          key={f.name}
          className={`badge ${f.encrypted ? "bg-yellow-lt" : "bg-secondary-lt"}`}
          title={[fieldKind(f), ...fieldMarks(f)].join(", ")}
          data-testid="data-field"
        >
          {f.name}
        </span>
      ))}
    </div>
  );
}

/** The pipelines that read, write or watch a type: each linked, with how (and through which use). */
export function PipelineLinks({ pipelines }: { pipelines: DataPipelineView[] }) {
  if (pipelines.length === 0) return <span className="text-secondary">none</span>;
  return (
    <>
      {pipelines.map((p, i) => (
        <Fragment key={p.pipelineId}>
          {i > 0 && <br />}
          <Link to={`/pipelines/${p.pipelineId}`} data-testid="data-pipeline">
            {p.name}
          </Link>{" "}
          <span className="text-secondary small">
            {p.how.join(", ")}
            {p.use ? ` (as ${p.use})` : ""}
          </span>
        </Fragment>
      ))}
    </>
  );
}

/** The Apps that use a type, each linked, with the fields they read. */
export function UsedByLinks({ usedBy }: { usedBy: DataTypeView["usedBy"] }) {
  if (usedBy.length === 0) return <span className="text-secondary">none</span>;
  return (
    <>
      {usedBy.map((u, i) => (
        <Fragment key={`${u.appId}/${u.use}`}>
          {i > 0 && <br />}
          <Link to={`/apps/${u.appId}`} data-testid="data-used-by">
            {u.app}
          </Link>{" "}
          <span className="text-secondary small">reads {u.fields.join(", ")}</span>
        </Fragment>
      ))}
    </>
  );
}
