/** M72-T6: what a version of an App removes, and what happens to the data saved for it. */
export function LossList({ losses }: Readonly<{ losses: string[] }>) {
  return (
    <ul className="small mb-0 ps-3" data-testid="loss-list">
      {losses.map((loss) => (
        <li key={loss}>{loss}</li>
      ))}
    </ul>
  );
}
