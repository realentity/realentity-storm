import { type ApprovedTargetView } from "@realentity/storm-shared";
import { IconShieldCheck } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";
import { ErrorAlert, Loading, Modal } from "./ui";

/**
 * M59-T5: the addresses and sites from an App's data that the user approved at a gate in Storm and that were sent to:
 * its later gates know them. Each can be forgotten, asking first: new again at the next gate. Hidden while there are none.
 */
export function ApprovedTargetsCard({ appId }: Readonly<{ appId: string }>) {
  const loaded = useLoad(() => api.apps.approvedTargets(appId), [appId]);
  const [asked, setAsked] = useState<ApprovedTargetView | null>(null);
  const action = useAction();
  if (!loaded.data) return loaded.error ? <ErrorAlert error={loaded.error} /> : <Loading />;
  if (loaded.data.length === 0) return null;

  const forget = async (target: ApprovedTargetView) => {
    const done = await action.run(async () => {
      await api.apps.forgetApprovedTarget(appId, target.approvedTargetId);
      return true;
    });
    setAsked(null);
    if (!done) return;
    toast.success(`Forgot ${target.value}`);
    loaded.reload();
  };

  return (
    <div className="card" data-testid="approved-targets">
      <div className="card-header">
        <h3 className="card-title d-flex align-items-center gap-2">
          <IconShieldCheck size={18} />
          Approved addresses
        </h3>
        <span className="card-subtitle ms-2">from its data, approved at a gate: its pipelines may send to them again</span>
      </div>
      <ErrorAlert error={action.error} />
      <div className="table-responsive">
        <table className="table table-vcenter card-table">
          <thead>
            <tr>
              <th>Address or site</th>
              <th>First approved</th>
              <th>Last approved</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {loaded.data.map((t) => (
              <tr key={t.approvedTargetId} data-testid="approved-target" data-value={t.value}>
                <td>
                  <div className="fw-bold text-break">{t.value}</div>
                  <div className="small text-secondary">{t.kind === "domain" ? "a site" : "an address"}</div>
                </td>
                <td className="text-nowrap">
                  {t.runId ? <Link to={`/runs/${t.runId}`}>{formatDateTime(t.firstApprovedAt)}</Link> : formatDateTime(t.firstApprovedAt)}
                </td>
                <td className="text-nowrap">{formatDateTime(t.lastApprovedAt)}</td>
                <td className="text-end">
                  <button type="button" className="btn btn-sm btn-ghost-danger" onClick={() => setAsked(t)} data-testid="forget-approved-target">
                    Forget
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {asked && (
        <Modal
          title={`Forget ${asked.value}?`}
          onClose={() => setAsked(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setAsked(null)}>
                Keep it
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={action.busy}
                onClick={() => void forget(asked)}
                data-testid="forget-approved-target-confirm"
              >
                Forget
              </button>
            </>
          }
        >
          The next gate that sends to it asks again: it is approved only when you tick it, in Storm.
        </Modal>
      )}
    </div>
  );
}
