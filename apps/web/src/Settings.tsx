import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ApiClient } from "@clipsync/client";
import { deleteAccountWithPassphrase, revokeWithPassphrase, setAccountEmail } from "@clipsync/client/account";
import { rekeyRecipients, rekeyVault } from "@clipsync/client/rekey";
import { currentKey, readClip, ringKeysFrom, type LockedRing } from "@clipsync/client/ring";
import { changePassphrase } from "@clipsync/client/vault";
import { DecryptError } from "@clipsync/crypto";
import type { AccountBilling, AccountPlan, BlobUsageResponse, Credentials, Device, WhoAmI } from "@clipsync/protocol";
import { checkoutAddress, describePurchase } from "./billing";
import { NewPassphrase, NONE_CHOSEN, passphraseProblem } from "./NewPassphrase";
import { RecoveryPanel } from "./Recovery";
import { cacheRing, isPersisted, keepLocked, syncRing } from "./session";
import { ago, bytes } from "./time";

export type Section = "devices" | "security" | "account" | "plan";
export const SECTIONS: [Section, string][] = [
  ["devices", "Devices"],
  ["security", "Security"],
  ["account", "Account"],
  ["plan", "Plan & usage"],
];

export function sectionFromPath(path: string): Section | null {
  const m = /^\/settings(?:\/(devices|security|account|plan))?\/?$/.exec(path);
  if (!m) return null;
  return (m[1] as Section | undefined) ?? "devices";
}

function message(err: unknown): string {
  if (err instanceof DecryptError) return "That is not this account's passphrase.";
  return err instanceof Error ? err.message : String(err);
}

const PLATFORM: Record<string, string> = {
  linux: "Linux",
  darwin: "macOS",
  macos: "macOS",
  windows: "Windows",
  win32: "Windows",
  web: "Browser",
  ios: "iPhone",
  android: "Android",
};

interface Props {
  api: ApiClient;
  creds: Credentials;
  ring: LockedRing;
  section: Section;
  onSection: (section: Section) => void;
  onBack: () => void;
  /** A re-key moved this tab to a new ring. */
  onRing: (ring: LockedRing) => void;
  onSignOut: () => void;
  /** The account is gone: forget everything. */
  onDeleted: () => void;
}

export function Settings(props: Props) {
  const { section, onSection, onBack } = props;
  // Set by a revoke, so the Security section opens on the re-key it suggests.
  const [rekeyFor, setRekeyFor] = useState<string | null>(null);
  return (
    <div className="app settings-page">
      <header className="topbar">
        <button type="button" className="back" onClick={onBack}>
          ← Clipboard
        </button>
        <h1>Settings</h1>
      </header>
      <div className="settings">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTIONS.map(([id, label]) => (
            <button type="button" key={id} className={id === section ? "on" : undefined} aria-current={id === section ? "page" : undefined} onClick={() => onSection(id)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="settings-pane">
          {section === "devices" && (
            <DevicesSection
              {...props}
              onRekey={(name) => {
                setRekeyFor(name);
                onSection("security");
              }}
            />
          )}
          {section === "security" && <SecuritySection {...props} rekeyFor={rekeyFor} onRekeyed={() => setRekeyFor(null)} />}
          {section === "account" && <AccountSection {...props} />}
          {section === "plan" && <PlanSection api={props.api} />}
        </div>
      </div>
    </div>
  );
}

function Group({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section className="group">
      <h2>{title}</h2>
      {intro && <p className="muted">{intro}</p>}
      {children}
    </section>
  );
}

/** One passphrase field, the same everywhere it is asked for. */
function Passphrase({
  id,
  label,
  value,
  onChange,
  autoFocus,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <label htmlFor={id}>
      <span>{label}</span>
      <input
        id={id}
        type="password"
        autoComplete="current-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoFocus={autoFocus}
        required
      />
    </label>
  );
}

/* ---------- Devices ---------- */

function DevicesSection({ api, creds, onSignOut, onRekey }: Props & { onRekey: (name: string) => void }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ id: string; passphrase: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [revoked, setRevoked] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  async function rename(e: FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    setBusy(true);
    setError(null);
    try {
      await api.renameDevice(renaming.id, renaming.name);
      setRenaming(null);
      load();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const load = useCallback(() => {
    api.devices().then(
      (r) => setDevices(r.devices),
      (err: unknown) => setError(message(err)),
    );
  }, [api]);
  useEffect(load, [load]);

  async function revoke(e: FormEvent, device: Device) {
    e.preventDefault();
    if (!confirming) return;
    setBusy(true);
    setError(null);
    try {
      await revokeWithPassphrase(api, device.id, confirming.passphrase);
      setRevoked(device.name);
      setConfirming(null);
      load();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const sorted = devices
    ? [...devices].sort((a, b) =>
        a.id === creds.deviceId ? -1 : b.id === creds.deviceId ? 1 : (b.lastSeen ?? 0) - (a.lastSeen ?? 0),
      )
    : [];

  return (
    <Group
      title="Devices"
      intro="Every device here can read your clipboard. Revoke one you no longer use, or have lost."
    >
      {revoked && (
        <div className="callout">
          <p>
            <strong>{revoked}</strong> is signed out and gets nothing new. It keeps the key to everything copied up to
            now, though. If it was lost or stolen, re-key: every clip moves to a key it never had.
          </p>
          <div className="row">
            <button type="button" className="primary" onClick={() => onRekey(revoked)}>
              Re-key now
            </button>
            <button type="button" className="link" onClick={() => setRevoked(null)}>
              Not now
            </button>
          </div>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {!devices && !error && <p className="muted">Loading…</p>}
      <ul className="list">
        {sorted.map((device) => {
          const self = device.id === creds.deviceId;
          if (renaming?.id === device.id) {
            return (
              <li key={device.id} className="item">
                <form className="rename" onSubmit={(e) => void rename(e)}>
                  <label htmlFor="rename-device" className="sr-only">
                    New name for {device.name}
                  </label>
                  <input
                    id="rename-device"
                    value={renaming.name}
                    maxLength={64}
                    onChange={(e) => setRenaming({ id: device.id, name: e.target.value })}
                    autoFocus
                    required
                  />
                  <button type="submit" className="primary" disabled={busy || !renaming.name.trim()}>
                    Save
                  </button>
                  <button type="button" className="link" onClick={() => setRenaming(null)}>
                    Cancel
                  </button>
                </form>
              </li>
            );
          }
          return (
            <li key={device.id} className="item">
              <div className="grow device-cols">
                <strong>
                  {device.name} {self && <span className="tag">This browser</span>}
                </strong>
                <span className="cell">{PLATFORM[device.platform] ?? device.platform}</span>
                <span className={self || device.online ? "cell live" : "cell measured"}>
                  {self || device.online ? "Online now" : device.lastSeen ? `Seen ${ago(device.lastSeen)}` : "Never seen"}
                </span>
                <span className="cell measured">Added {new Date(device.createdAt).toLocaleDateString()}</span>
              </div>
              <button type="button" className="link" onClick={() => setRenaming({ id: device.id, name: device.name })}>
                Rename
              </button>
              {self ? (
                <button type="button" onClick={onSignOut}>Sign out</button>
              ) : (
                confirming?.id !== device.id && (
                  <button type="button" className="danger" onClick={() => setConfirming({ id: device.id, passphrase: "" })}>
                    Revoke
                  </button>
                )
              )}
              {confirming?.id === device.id && (
                <form className="revoke" onSubmit={(e) => void revoke(e, device)}>
                  <Passphrase
                    id="revoke-passphrase"
                    label={`Your passphrase, to sign out ${device.name}`}
                    value={confirming.passphrase}
                    onChange={(passphrase) => setConfirming({ id: device.id, passphrase })}
                    autoFocus
                  />
                  <div className="row">
                    <button type="submit" className="danger solid" disabled={busy || !confirming.passphrase}>
                      {busy ? "Revoking…" : "Revoke"}
                    </button>
                    <button type="button" className="link" onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </Group>
  );
}

/* ---------- Security ---------- */

function SecuritySection({ api, creds, ring, onRing, rekeyFor, onRekeyed }: Props & { rekeyFor: string | null; onRekeyed: () => void }) {
  return (
    <>
      <ChangePassphrase api={api} creds={creds} ring={ring} />
      <Group title="Recovery key">
        <RecoveryPanel api={api} account={creds.userId} kdfSalt={creds.kdfSalt} vaultKey={currentKey(ring)} embedded />
      </Group>
      <KeepUnlocked creds={creds} ring={ring} />
      <Rekey api={api} creds={creds} ring={ring} onRing={onRing} open={rekeyFor !== null} reason={rekeyFor} onRekeyed={onRekeyed} />
    </>
  );
}

function ChangePassphrase({ api, creds, ring }: Pick<Props, "api" | "creds" | "ring">) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState(NONE_CHOSEN);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { email } = await api.me();
      const problem = await passphraseProblem(next, email ? [email] : []);
      if (problem) return setError(problem);
      await changePassphrase(api, { account: creds.userId, kdfSalt: creds.kdfSalt, ring }, current, next.value);
      setDone(true);
      setOpen(false);
      setCurrent("");
      setNext(NONE_CHOSEN);
    } catch (err) {
      setError(err instanceof DecryptError ? "That is not the current passphrase. Nothing was changed." : message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Group title="Passphrase" intro="Opens your history on a new device. Changing it re-encrypts nothing; your other devices keep working.">
      {done && <p className="ok">Passphrase changed. Use the new one from now on.</p>}
      {!open ? (
        <div className="row">
          <button type="button" onClick={() => (setOpen(true), setDone(false))}>Change passphrase</button>
        </div>
      ) : (
        <form className="form" onSubmit={(e) => void submit(e)}>
          <Passphrase id="pp-current" label="Current passphrase" value={current} onChange={setCurrent} autoFocus />
          <NewPassphrase label="New passphrase" chosen={next} onChange={setNext} />
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Changing…" : "Change it"}
            </button>
            <button type="button" className="link" onClick={() => (setOpen(false), setError(null))}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Group>
  );
}

function KeepUnlocked({ creds, ring }: Pick<Props, "creds" | "ring">) {
  const [persisted, setPersisted] = useState(isPersisted);
  return (
    <Group
      title="This browser"
      intro="Normally closing the tab locks ClipSync again. Keeping it open makes the share sheet work without the passphrase, but anyone who can open this browser can read your clipboard."
    >
      <label className="checkbox" htmlFor="keep-unlocked">
        <input
          id="keep-unlocked"
          type="checkbox"
          checked={persisted}
          onChange={(e) => {
            // A browser that can't store keys can't keep them: show what is so.
            void cacheRing(ring, creds, e.target.checked).then(() => setPersisted(isPersisted()));
          }}
        />
        <span>Stay open after the tab closes</span>
      </label>
    </Group>
  );
}

function Rekey({
  api,
  creds,
  ring,
  onRing,
  open: openAtFirst,
  reason,
  onRekeyed,
}: {
  api: ApiClient;
  creds: Credentials;
  ring: LockedRing;
  onRing: (ring: LockedRing) => void;
  open: boolean;
  reason: string | null;
  /** Done, so that coming back here doesn't suggest it again. */
  onRekeyed: () => void;
}) {
  const [open, setOpen] = useState(openAtFirst);
  const [passphrase, setPassphrase] = useState("");
  // The key goes to exactly the devices listed here (decisions §58).
  const [recipients, setRecipients] = useState<Awaited<ReturnType<typeof rekeyRecipients>> | null>(null);
  const [phase, setPhase] = useState<"idle" | "rotating" | "moving">("idle");
  const [moved, setMoved] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ reencrypted: number; unreadable: number; unsealed: string[] } | null>(null);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setRecipients(null);
    // Checked against the key held now: the ring moves on during the re-key.
    api
      .devices()
      .then(({ devices }) => rekeyRecipients(devices, { account: creds.userId, ring }))
      .then(
        (r) => current && setRecipients(r),
        (err) => current && setError(message(err)),
      );
    return () => {
      current = false;
    };
  }, [api, open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!recipients) return;
    setPhase("rotating");
    setError(null);
    try {
      const done = await rekeyVault(
        api,
        { account: creds.userId, kdfSalt: creds.kdfSalt, ring },
        passphrase,
        {
          devices: recipients.receive,
          keep: keepLocked(creds),
          onRotated: async (next) => {
            await cacheRing(next, creds);
            // This browser was sealed a copy like the rest: don't leave it there.
            await syncRing(api, creds, next).catch(() => undefined);
            onRing(next);
            setPhase("moving");
          },
          onProgress: setMoved,
        },
      );
      setResult({ reencrypted: done.reencrypted, unreadable: done.unreadable, unsealed: done.unsealed.map((d) => d.name) });
      setOpen(false);
      setPassphrase("");
      onRekeyed();
    } catch (err) {
      setError(message(err));
    } finally {
      setPhase("idle");
    }
  }

  return (
    <Group
      title="Re-key the vault"
      intro="Moves every clip to a new key. Your devices get it automatically; revoked ones don’t, so the key they kept opens nothing. Do this after revoking a lost device."
    >
      {result && (
        <div className="ok">
          <p>
            Re-keyed. {result.reencrypted} clip{result.reencrypted === 1 ? "" : "s"} moved to the new key.
            {result.unreadable > 0 && ` ${result.unreadable} could not be opened here and stay under the old key.`}
          </p>
          {result.unsealed.length > 0 && (
            <p>
              These devices did not get the new key and must be added again: {result.unsealed.join(", ")}.
            </p>
          )}
        </div>
      )}
      {!open ? (
        <div className="row">
          <button type="button" onClick={() => (setOpen(true), setResult(null))}>Re-key…</button>
        </div>
      ) : (
        <form className="form" onSubmit={(e) => void submit(e)}>
          {reason && <p className="muted">After revoking {reason}.</p>}
          {recipients && (
            <>
              <p>These devices get the new key. If there is one you don’t recognize, cancel and revoke it first.</p>
              <RecipientList devices={recipients.receive} self={creds.deviceId} />
              {recipients.left.length > 0 && (
                <>
                  <p>These don’t, because this browser can’t check their keys. To include one, open ClipSync on it, then open this form again. Otherwise it must be added again:</p>
                  <RecipientList devices={recipients.left} self={creds.deviceId} />
                </>
              )}
            </>
          )}
          <Passphrase id="rekey-pp" label="Passphrase" value={passphrase} onChange={setPassphrase} autoFocus />
          {error && <p className="error">{error}</p>}
          {phase === "moving" && <p className="muted">New key in place. Moving history… {moved} so far. Keep this tab open; if it is interrupted, <code>clipsync rekey --finish</code> resumes it.</p>}
          <div className="row">
            <button type="submit" className="primary" disabled={phase !== "idle" || !recipients}>
              {phase === "idle" ? "Re-key now" : phase === "rotating" ? "Rotating…" : "Moving history…"}
            </button>
            {phase === "idle" && (
              <button type="button" className="link" onClick={() => (setOpen(false), setError(null))}>
                Cancel
              </button>
            )}
          </div>
        </form>
      )}
    </Group>
  );
}

function RecipientList({ devices, self }: { devices: Device[]; self: string }) {
  return (
    <ul className="list">
      {devices.map((device) => (
        <li key={device.id} className="item">
          <div className="grow device-cols">
            <strong>
              {device.name} {device.id === self && <span className="tag">This browser</span>}
            </strong>
            <span className="cell">{PLATFORM[device.platform] ?? device.platform}</span>
            <span className="cell measured">{device.lastSeen ? `Seen ${ago(device.lastSeen)}` : "Never seen"}</span>
            <span className="cell measured">Added {new Date(device.createdAt).toLocaleDateString()}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}

/* ---------- Account ---------- */

function AccountSection({ api, creds, ring, onDeleted }: Props) {
  const [me, setMe] = useState<WhoAmI | null>(null);
  const load = useCallback(() => {
    api.me().then(setMe, () => undefined);
  }, [api]);
  useEffect(load, [load]);
  return (
    <>
      <EmailGroup api={api} email={me?.email ?? null} loaded={me !== null} onChanged={load} />
      <ExportGroup api={api} creds={creds} ring={ring} />
      <DeleteGroup api={api} hasEmail={Boolean(me?.email)} onDeleted={onDeleted} />
    </>
  );
}

function EmailGroup({
  api,
  email,
  loaded,
  onChanged,
}: {
  api: ApiClient;
  email: string | null;
  loaded: boolean;
  onChanged: () => void;
}) {
  const [step, setStep] = useState<"idle" | "address" | "code">("idle");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.requestEmailCode(address.trim());
      setStep("code");
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await setAccountEmail(api, { email: address.trim(), code: code.trim(), passphrase });
      setStep("idle");
      setCode("");
      setPassphrase("");
      onChanged();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const cancel = () => (setStep("idle"), setError(null));

  return (
    <Group title="Email" intro="Where sign-in, recovery and deletion notices go. It is the only thing about you the server can read.">
      {step === "idle" && (
        <div className="item">
          <div className="grow">
            <strong>{loaded ? (email ?? "No address") : "…"}</strong>
            {!email && loaded && <small>Without one, signing in from a new browser and confirming by email can’t work.</small>}
          </div>
          <button type="button" onClick={() => setStep("address")}>{email ? "Change" : "Add"}</button>
        </div>
      )}
      {step === "address" && (
        <form className="form" onSubmit={(e) => void send(e)}>
          <label htmlFor="email-new">
            <span>New address</span>
            <input id="email-new" type="email" autoComplete="email" value={address} onChange={(e) => setAddress(e.target.value)} autoFocus required />
          </label>
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Sending…" : "Send a code"}
            </button>
            <button type="button" className="link" onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {step === "code" && (
        <form className="form" onSubmit={(e) => void save(e)}>
          <p className="muted">We sent a six-digit code to {address}.</p>
          <label htmlFor="email-code">
            <span>Code</span>
            <input id="email-code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} autoFocus required />
          </label>
          <Passphrase id="email-pp" label="Passphrase" value={passphrase} onChange={setPassphrase} />
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Saving…" : "Save address"}
            </button>
            <button type="button" className="link" onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Group>
  );
}

function ExportGroup({ api, creds, ring }: { api: ApiClient; creds: Credentials; ring: LockedRing }) {
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    setCount(0);
    try {
      const keys = await ringKeysFrom(ring, creds.kdfSalt);
      const out: unknown[] = [];
      let before: string | number | undefined;
      do {
        const page = await api.listClips(200, before);
        for (const clip of page.clips) {
          try {
            const opened = await readClip(keys, clip, creds.userId);
            out.push({
              id: clip.id,
              type: clip.type,
              createdAt: new Date(clip.createdAt).toISOString(),
              device: clip.deviceId,
              pinned: clip.pinned,
              ...(clip.type === "text" ? { text: opened.text } : { file: opened.file && { name: opened.file.name, mime: opened.file.mime, size: opened.file.size } }),
            });
          } catch {
            out.push({ id: clip.id, type: clip.type, createdAt: new Date(clip.createdAt).toISOString(), unreadable: true });
          }
        }
        setCount(out.length);
        before = page.nextCursor ?? undefined;
      } while (before !== undefined);
      const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), clips: out }, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `clipsync-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Group
      title="Export"
      intro={
        <>
          Your history, decrypted here in the browser, as one JSON file. Images and files are listed by name; for their
          contents use <code>clipsync export &lt;dir&gt;</code>.
        </>
      }
    >
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button type="button" onClick={() => void run()} disabled={busy}>
          {busy ? `Decrypting… ${count}` : "Download history"}
        </button>
      </div>
    </Group>
  );
}

function DeleteGroup({
  api,
  hasEmail,
  onDeleted,
}: {
  api: ApiClient;
  hasEmail: boolean;
  onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [by, setBy] = useState<"passphrase" | "email">("passphrase");
  const [secret, setSecret] = useState("");
  const [typed, setTyped] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode() {
    setBusy(true);
    setError(null);
    try {
      await api.requestDeletionCode();
      setCodeSent(true);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (by === "passphrase") await deleteAccountWithPassphrase(api, secret);
      else await api.deleteAccount({ emailCode: secret.trim() });
      onDeleted();
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <Group title="Delete account" intro="Removes every clip, file and device, for good. Nobody can undo it, including us.">
      {!open ? (
        <div className="row">
          <button type="button" className="danger" onClick={() => setOpen(true)}>
            Delete account…
          </button>
        </div>
      ) : (
        <form className="form danger-zone" onSubmit={(e) => void submit(e)}>
          {hasEmail && (
            <div className="segmented" role="radiogroup" aria-label="Confirm with">
              <button type="button" role="radio" aria-checked={by === "passphrase"} className={by === "passphrase" ? "on" : undefined} onClick={() => (setBy("passphrase"), setSecret(""))}>
                Passphrase
              </button>
              <button type="button" role="radio" aria-checked={by === "email"} className={by === "email" ? "on" : undefined} onClick={() => (setBy("email"), setSecret(""))}>
                Emailed code
              </button>
            </div>
          )}
          {by === "passphrase" ? (
            <Passphrase id="del-pp" label="Passphrase" value={secret} onChange={setSecret} autoFocus />
          ) : !codeSent ? (
            <div className="row">
              <button type="button" onClick={() => void sendCode()} disabled={busy}>
                {busy ? "Sending…" : "Email me a code"}
              </button>
            </div>
          ) : (
            <label htmlFor="del-code">
              <span>Code from the email</span>
              <input id="del-code" inputMode="numeric" autoComplete="one-time-code" value={secret} onChange={(e) => setSecret(e.target.value)} autoFocus required />
            </label>
          )}
          <label htmlFor="del-typed">
            <span>
              Type <strong>delete</strong> to confirm
            </span>
            <input id="del-typed" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" required />
          </label>
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button type="submit" className="danger solid" disabled={busy || typed.trim().toLowerCase() !== "delete" || !secret}>
              {busy ? "Deleting…" : "Delete everything"}
            </button>
            <button type="button" className="link" onClick={() => (setOpen(false), setError(null))}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Group>
  );
}

/* ---------- Plan & usage ---------- */

function PlanSection({ api }: { api: ApiClient }) {
  const [plan, setPlan] = useState<AccountPlan | null | undefined>(undefined);
  const [usage, setUsage] = useState<BlobUsageResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    // Servers before /api/account/plan: show what usage alone says.
    api.accountPlan().then(setPlan, () => setPlan(null));
    api.blobUsage().then(setUsage, (err: unknown) => setError(message(err)));
  }, [api]);
  useEffect(load, [load]);

  const mine = usage?.account;
  const storageCap = plan?.storageBytes ?? mine?.storageBytes ?? usage?.storageBudgetBytes ?? 0;
  const stored = mine?.storedBytes ?? usage?.storedBytes ?? 0;
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

  return (
    <>
      <Group title="Plan & usage">
        {error && <p className="error">{error}</p>}
        {(!usage || plan === undefined) && !error && <p className="muted">Loading…</p>}
        {usage && plan !== undefined && (
          <>
            <dl className="usage">
              <div>
                <dt>Plan</dt>
                <dd className="plan-name">{plan?.name ?? mine?.plan ?? "default"}</dd>
              </div>
              {plan && (
                <div>
                  <dt>History</dt>
                  <dd>
                    Text kept {days(plan.textTtlDays)}, images and files {days(plan.fileTtlDays)}. Pinned clips never
                    expire.{!plan.files && " Files other than images don’t sync on this plan."}
                  </dd>
                </div>
              )}
              {plan &&
                (plan.maxDevices !== null ? (
                  <Meter label="Devices" value={plan.devices} max={plan.maxDevices} />
                ) : (
                  <div>
                    <dt>Devices</dt>
                    <dd>{plan.devices}, with no limit</dd>
                  </div>
                ))}
              {plan?.maxPins != null && <Meter label="Pinned clips" value={plan.pins ?? 0} max={plan.maxPins} />}
              <Meter label="File storage" value={stored} max={storageCap} format={bytes} />
              {mine?.classABudget != null && <Meter label={`Uploads this month (${usage.month})`} value={mine.classA} max={mine.classABudget} />}
              {mine?.classBBudget != null && <Meter label={`Downloads this month (${usage.month})`} value={mine.classB} max={mine.classBBudget} />}
            </dl>
            <p className="muted small">When files reach the storage limit, your oldest unpinned ones make room for new ones.</p>
          </>
        )}
      </Group>
      <Billing api={api} onBought={load} />
    </>
  );
}

/** How long to look for a purchase after paying: the payment service tells the server, not this page. */
const LOOK_EVERY_MS = 3000;
const LOOKS = 20;

/** Buying and managing a plan, on a server that sells them; nothing on one that doesn't (decisions §71). */
function Billing({ api, onBought }: { api: ApiClient; onBought: () => void }) {
  const [billing, setBilling] = useState<AccountBilling | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  // The payment page sends people back here with ?paid=<the kind of purchase>.
  const [paid] = useState(() => new URLSearchParams(window.location.search).get("paid"));
  const [looks, setLooks] = useState(0);
  const waiting = paid !== null && billing !== null && billing.purchase?.kind !== paid;

  useEffect(() => {
    api.billing().then(setBilling, (err: unknown) => setError(message(err)));
  }, [api, looks]);
  useEffect(() => {
    if (!waiting || looks >= LOOKS) return;
    const timer = setTimeout(() => setLooks((n) => n + 1), LOOK_EVERY_MS);
    return () => clearTimeout(timer);
  }, [waiting, looks, billing]);
  const bought = billing?.purchase?.kind;
  useEffect(() => {
    if (paid !== null && bought === paid) onBought();
  }, [paid, bought, onBought]);

  async function choose(offer: string) {
    setOpening(offer);
    setError(null);
    try {
      window.location.assign(checkoutAddress((await api.checkout(offer)).url));
    } catch (err) {
      setError(message(err));
      setOpening(null);
    }
  }

  if (!billing) return error ? <Group title="Billing"><p className="error">{error}</p></Group> : null;
  const { offers, purchase, manageUrl } = billing;
  if (!offers.length && !purchase) return null;
  return (
    <Group title={purchase ? "Billing" : "Upgrade"}>
      {waiting && (
        <p className="ok" role="status">
          {looks < LOOKS ? "Thank you. Waiting for the payment to be confirmed…" : "The payment isn’t confirmed yet. It can take up to an hour; you don’t need to pay again."}
        </p>
      )}
      {purchase && <p className={purchase.status === "past_due" ? "error" : undefined}>{describePurchase(purchase)}</p>}
      {offers.length > 0 && !waiting && (
        <ul className="list">
          {offers.map((offer) => (
            <li className="item" key={offer.id}>
              <div className="grow">
                <strong>{offer.label}</strong>
                <small>{offer.price}, plus any sales tax</small>
              </div>
              <button type="button" className={purchase ? undefined : "primary"} aria-label={`Choose ${offer.label}`} disabled={opening !== null} onClick={() => void choose(offer.id)}>
                {opening === offer.id ? "Opening…" : "Choose"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error">{error}</p>}
      {manageUrl && (
        <>
          <div className="row">
            <a className="button secondary" href={manageUrl} target="_blank" rel="noreferrer">
              Manage billing
            </a>
          </div>
          <p className="muted small">Invoices, payment method and cancelling. Sign in there with the email address you paid with.</p>
        </>
      )}
    </Group>
  );
}

function Meter({ label, value, max, format = String }: { label: string; value: number; max: number; format?: (n: number) => string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <meter min={0} max={max || 1} value={value} low={(max || 1) * 0.75} high={(max || 1) * 0.9} optimum={0} />
        <span className="muted small">
          {format(value)} of {format(max)}
        </span>
      </dd>
    </div>
  );
}
