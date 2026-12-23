/** Choosing a passphrase, the same wherever one is chosen: a strong one is offered first (decisions §68). */

import { useEffect, useState } from "react";
import { suggestPassphrase, weakness } from "@clipsync/client/passphrase";

export interface ChosenPassphrase {
  value: string;
  again: string;
}

export const NONE_CHOSEN: ChosenPassphrase = { value: "", again: "" };

/** Why the form can't go on with this one, or null. `known` is what a guesser would know: the address. */
export async function passphraseProblem({ value, again }: ChosenPassphrase, known: string[] = []): Promise<string | null> {
  return value === again ? weakness(value, known) : "The passphrases don’t match.";
}

export function NewPassphrase({
  label,
  chosen,
  onChange,
}: {
  label: string;
  chosen: ChosenPassphrase;
  onChange: (chosen: ChosenPassphrase) => void;
}) {
  const [suggested, setSuggested] = useState<string | null>(null);
  const suggest = () => void suggestPassphrase().then(setSuggested, () => setSuggested(null));
  useEffect(suggest, []);
  const using = suggested !== null && chosen.value === suggested;

  return (
    <>
      {suggested && (
        // No copy button: ClipSync itself would sync what it copied.
        <div className="suggested">
          <span className="muted small">A passphrase nobody will guess</span>
          <p className="recovery-key">{suggested}</p>
          <div className="row">
            <button type="button" disabled={using} onClick={() => onChange({ value: suggested, again: suggested })}>
              {using ? "Using it" : "Use this one"}
            </button>
            <button type="button" className="link" onClick={() => (using && onChange(NONE_CHOSEN), suggest())}>
              Suggest another
            </button>
          </div>
          {using && <p className="small">Save it in a password manager, or on paper, before you go on.</p>}
        </div>
      )}
      <label>
        <span>{label}</span>
        <input
          type="password"
          autoComplete="new-password"
          value={chosen.value}
          onChange={(e) => onChange({ ...chosen, value: e.target.value })}
          required
        />
      </label>
      <label>
        <span>{label}, again</span>
        <input
          type="password"
          autoComplete="new-password"
          value={chosen.again}
          onChange={(e) => onChange({ ...chosen, again: e.target.value })}
          required
        />
      </label>
    </>
  );
}
