import { useState, type FormEvent, type ReactNode } from "react";
import { DecryptError } from "@clipsync/crypto";

/** Gets the vault key itself, which this browser can't read (decisions §20). */
export type OpenVaultKey = (passphrase: string) => Promise<string>;

/**
 * Asks for the passphrase and hands the vault key it opens to `use`, once.
 * Neither is kept: the key only ever exists inside the submit.
 */
export function VaultKeyForm({
  open,
  use,
  action,
  busyLabel,
  autoFocus,
  children,
}: {
  open: OpenVaultKey;
  use: (vaultKey: string) => Promise<void>;
  action: string;
  busyLabel: string;
  autoFocus?: boolean;
  /** Beside the button. */
  children?: ReactNode;
}) {
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const vaultKey = await open(passphrase);
      setPassphrase("");
      await use(vaultKey);
    } catch (err) {
      setError(
        err instanceof DecryptError
          ? "That is not this account's passphrase."
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form" onSubmit={(e) => void submit(e)}>
      <label htmlFor="vault-key-passphrase">
        <span>Your passphrase</span>
        <input
          id="vault-key-passphrase"
          type="password"
          autoComplete="current-password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          autoFocus={autoFocus}
          required
        />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        <button type="submit" className="primary" disabled={busy || !passphrase} aria-busy={busy}>
          {busy ? busyLabel : action}
        </button>
        {children}
      </div>
    </form>
  );
}
