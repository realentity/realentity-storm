import type { AppIssue } from "@realentity/storm-shared";

/** M72-T7e: why the saved data doesn't allow a version of an App: a save of it is refused. */
export function DataIssues({ issues, testId }: Readonly<{ issues: readonly AppIssue[]; testId: string }>) {
  if (issues.length === 0) return null;
  return (
    <div className="text-danger" data-testid={testId}>
      <div className="fw-bold mb-1">The saved data doesn't allow this</div>
      <ul className="small mb-0 ps-3">
        {issues.map(({ path, message }) => (
          <li key={`${path}: ${message}`}>
            <code>{path}</code> {message}
          </li>
        ))}
      </ul>
    </div>
  );
}
