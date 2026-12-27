import type { AppUsedByView } from "@realentity/storm-shared";
import { Link } from "react-router-dom";

/** M66-T4: other Apps' uses a draft would no longer fit, and why. */
export function UsedByList({ usedBy }: Readonly<{ usedBy: AppUsedByView[] }>) {
  return (
    <ul className="small mb-0 ps-3" data-testid="used-by-list">
      {usedBy.map((u) => (
        <li key={`${u.appId}:${u.use}`}>
          <Link to={`/apps/${u.appId}`}>{u.app}</Link> reads its {u.typeTitle} ({u.fields.join(", ")}): {u.problems?.join("; ")}
        </li>
      ))}
    </ul>
  );
}
