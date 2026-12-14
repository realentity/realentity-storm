import { type ProposedMapping } from "@realentity/storm-shared";
import { IconArrowsRightLeft } from "@tabler/icons-react";
import { Link } from "react-router-dom";

/**
 * M75-T5: a proposal's mappers (data.mapTo), field by field (field ← path), for the user to check before it is saved;
 * once saved, each opens its mapper in the pipeline's editor.
 */
export function ProposedMappings({ mappings, editor }: Readonly<{ mappings: ProposedMapping[]; editor: string | null }>) {
  if (mappings.length === 0) return null;
  return (
    <div className="d-flex flex-column gap-2">
      {mappings.map((m) => (
        <div key={m.step} data-testid="proposed-mapping" data-step={m.step}>
          <div className="small fw-bold d-flex align-items-center gap-2">
            <IconArrowsRightLeft size={16} />
            <span>
              {m.step}: maps onto {m.type || "its type"}
            </span>
            {editor && (
              <Link to={`${editor}?map=${encodeURIComponent(m.step)}`} className="fw-normal" data-testid="proposed-mapping-open">
                Open its mapper
              </Link>
            )}
          </div>
          {m.fields.length === 0 ? (
            <div className="small text-secondary">No field mapped yet: map them from a sample on its card.</div>
          ) : (
            <table className="table table-sm small mb-0 w-auto">
              <tbody>
                {m.fields.map((f) => (
                  <tr key={f.field} data-testid="proposed-mapping-field">
                    <td className="text-nowrap">{f.field}</td>
                    <td className="text-secondary">←</td>
                    <td>
                      <code>{f.path}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </div>
  );
}
