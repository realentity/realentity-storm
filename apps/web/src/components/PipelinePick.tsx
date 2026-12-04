/** A pipeline of the user's, as a picker lists it. */
export interface PipelineChoice {
  id: string;
  name: string;
}

/**
 * M72-T10 (references by id): the pipelines a card may name, what each name in the text is bound to now (by id; none:
 * absent or null), and a pick, recorded by id.
 */
export interface PipelinePicks {
  pipelines: PipelineChoice[];
  bound: Readonly<Record<string, string | null>>;
  onPick: (name: string, id: string | null) => void;
}

/**
 * The pipeline a card names, picked from the user's pipelines: it shows the one the name is bound to, by id, or that
 * it is bound to none; a pick writes the pipeline's name in the text and binds it by id.
 */
export function PipelinePick({
  name,
  picks,
  onName,
  disabled,
  label,
  testId,
}: Readonly<{
  /** The name in the text; empty: none yet. */
  name: string;
  picks: PipelinePicks;
  /** Writes a name in the text. */
  onName: (name: string) => void;
  disabled: boolean;
  label: string;
  testId: string;
}>) {
  const bound = (name && picks.bound[name]) || "";
  return (
    <select
      className="form-select form-select-sm w-auto"
      value={bound}
      disabled={disabled}
      onChange={(e) => {
        const chosen = picks.pipelines.find((p) => p.id === e.target.value);
        if (!chosen) {
          if (name) picks.onPick(name, null);
          return;
        }
        if (chosen.name !== name) onName(chosen.name);
        picks.onPick(chosen.name, chosen.id);
      }}
      aria-label={label}
      data-testid={testId}
    >
      <option value="">{name ? `"${name}": no pipeline` : "a pipeline…"}</option>
      {picks.pipelines.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}
