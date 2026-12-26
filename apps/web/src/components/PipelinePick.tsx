import { type PipelineChoice } from "../lib/pipeline-choice";

/**
 * M72-T10 (references by id): the pipelines a card may name, what each reference in the text is bound to now (by id;
 * none: absent or null), and a pick, recorded by id.
 */
export interface PipelinePicks {
  pipelines: PipelineChoice[];
  bound: Readonly<Record<string, string | null>>;
  onPick: (name: string, id: string | null) => void;
}

/**
 * The pipeline a card names, picked from the user's pipelines: it shows the one the reference is bound to, by id, or
 * that it is bound to none; a pick writes the pipeline's acronym in the text (M74-T2c2) and binds it by id.
 */
export function PipelinePick({
  name,
  picks,
  onName,
  disabled,
  label,
  testId,
}: Readonly<{
  /** The reference in the text; empty: none yet. */
  name: string;
  picks: PipelinePicks;
  /** Writes a reference in the text. */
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
        if (chosen.ref !== name) onName(chosen.ref);
        picks.onPick(chosen.ref, chosen.id);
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
