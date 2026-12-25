/**
 * Shared wire contract between the Worker, the desktop agent and the web UI.
 *
 * Everything the server sees is ciphertext. `envelope` is an opaque string
 * produced by @clipsync/crypto; the server never parses it.
 */

export const PROTOCOL_VERSION = 1;

/** Max size of a single encrypted envelope accepted by the API (bytes). */
export const MAX_ENVELOPE_BYTES = 256 * 1024;

/** How long a clip lives before the purge cron removes it (unless pinned). */
export const DEFAULT_TTL_DAYS = 30;

/** Most clips one re-encryption request may carry. */
export const MAX_REENCRYPT_BATCH = 50;

/**
 * ApiError.error when a clip is written under a vault key the account has
 * rotated away from. The client should fetch its sealed copy of the new key
 * (GET /api/vault/sealed) and write again.
 */
export const STALE_EPOCH_ERROR = "stale_epoch";

/**
 * Image and file clips keep their bytes in R2 as encrypted chunks (see
 * `/api/blobs`); the row holds a v2 envelope of their metadata, which
 * includes the key the chunks are encrypted under.
 */
export type ClipType = "text" | "image" | "file";

/** How long an unpinned image or file lives. Shorter than text: they are big. */
export const FILE_TTL_DAYS = 7;

/** Plaintext bytes per encrypted blob chunk. The last chunk may be shorter. */
export const BLOB_CHUNK_BYTES = 1024 * 1024;

/** AES-GCM overhead per chunk: a 12-byte IV and a 16-byte tag. */
export const BLOB_CHUNK_OVERHEAD = 28;

/** Largest image or file, in plaintext bytes. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/**
 * ApiError.error when R2 work would exceed the monthly budget the Worker
 * keeps under Cloudflare's free tier (see apps/worker/src/r2.ts).
 */
export const R2_BUDGET_ERROR = "r2_budget";

/**
 * Header naming the agent build that makes a request: a release tag
 * ("v0.3.0"), or a commit for a build from a checkout. Browsers and the
 * tray send none.
 */
export const AGENT_VERSION_HEADER = "x-clipsync-agent";

/**
 * ApiError.error (HTTP 426) when an agent release older than the Worker's
 * MIN_AGENT_VERSION tries to write. It may read, and should update.
 */
export const AGENT_OUTDATED_ERROR = "agent_outdated";

/** A release tag, "v1.2.3", as numbers; null for anything else. */
export function parseRelease(tag: string): [number, number, number] | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Whether release `a` is older than release `b`. False when either is not a
 * release tag: a build from a checkout is never "old", and never updated.
 */
export function isOlderRelease(a: string, b: string): boolean {
  const x = parseRelease(a);
  const y = parseRelease(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i]! < y[i]!;
  }
  return false;
}

export type Platform = "linux" | "macos" | "windows" | "web" | "other";

export interface Device {
  id: string;
  name: string;
  platform: Platform;
  createdAt: number;
  lastSeen: number | null;
  /** True while the device holds an open sync WebSocket. */
  online?: boolean;
  /**
   * The device's long-term ECDH public key, raw P-256 point, base64url. A
   * re-key seals the new vault key to it. null until the device registers one.
   */
  publicKey: string | null;
  /**
   * The voucher for `publicKey` under the current vault key (decisions §56).
   * null, or absent from an older server, until the device publishes one.
   */
  keyVoucher?: string | null;
}

export interface Clip {
  id: string;
  deviceId: string;
  type: ClipType;
  /**
   * Ciphertext envelope. `v2.<header>.<iv>.<ct>` binds the copying device,
   * copy time and type to the ciphertext (clients check them against this
   * row); legacy `v1.<iv>.<ct>` carries nothing but the text.
   */
  envelope: string;
  /** HMAC of the plaintext under the user's dedupe key. Never a bare hash. */
  contentHash: string;
  /** Plaintext byte length, kept for UI display only. */
  size: number;
  pinned: boolean;
  createdAt: number;
  expiresAt: number | null;
  /** Which vault key encrypted this clip: the account's epoch when written. */
  keyEpoch: number;
  /** The encrypted bytes of an image or file clip; null for text. */
  blobId: string | null;
}

/* ------------------------------------------------------------------ */
/* REST                                                                */
/* ------------------------------------------------------------------ */

export interface BootstrapRequest {
  adminSecret: string;
  deviceName: string;
  platform: Platform;
}

/** POST /api/signup: an account and its first device (decisions §45). */
export interface SignupRequest {
  email: string;
  /** The six digits mailed to `email`, on a server with open signup. */
  code?: string;
  /** Or an admin's signup invite, `SIGNUP-…`, on any server. */
  invite?: string;
  deviceName: string;
  platform: Platform;
}

export interface MintSignupInviteResponse {
  code: string;
  expiresAt: number;
}

export interface SigninSaltResponse {
  kdfSalt: string;
  /** How the passphrase becomes keys: `ARGON2ID` in @clipsync/crypto, or null for PBKDF2. Absent from servers before §66. */
  kdf?: string | null;
}

/** DELETE /api/account (decisions §46): one of the two confirmations. */
export interface DeleteAccountRequest {
  /** The passphrase's proof, as for sign-in. */
  authProof?: string;
  /** Or the code POST /api/account/deletion-code mailed to the account. */
  emailCode?: string;
}

/** DELETE /api/devices/:id (decisions §65). */
export interface RevokeDeviceRequest {
  /** The passphrase's proof. Needed once the account has a passphrase. */
  authProof?: string;
}

/**
 * POST /api/account/passphrase-reset (decisions §50): the server's operator
 * resets a forgotten passphrase from one of the account's own devices. It
 * takes both the admin secret and a device token, and the device wraps the
 * vault key it already holds, so nothing is re-encrypted.
 */
export interface AdminPassphraseResetRequest {
  adminSecret: string;
  /** The vault key of `keyEpoch`, wrapped under the new passphrase ("k1."). */
  wrappedVaultKey: string;
  /** The KDF of the passphrase it is wrapped under; PBKDF2 when absent. */
  kdf?: string | null;
  /** SHA-256 of the new passphrase's proof. */
  authHash: string;
  keyEpoch: number;
}

/**
 * GET /api/signup: how this server takes new accounts. `open`: by a code
 * mailed to the address. Otherwise only with an invite from its operator.
 */
export interface SignupInfo {
  open: boolean;
}

/** PUT /api/account/email (decisions §47): set the account's address. */
export interface SetEmailRequest {
  email: string;
  /** The code POST /api/account/email/code mailed to `email`. */
  code: string;
  /** The passphrase's proof: a device token alone can't move the address. */
  authProof: string;
}

/** GET /api/account/export: the account as the server holds it, all ciphertext. */
export interface AccountExport {
  version: 1;
  exportedAt: number;
  account: {
    id: string;
    email: string | null;
    plan: string;
    createdAt: number;
    kdfSalt: string;
    kdf?: string | null;
    wrappedVaultKey: string | null;
    keyEpoch: number;
  };
  devices: Device[];
  clips: Clip[];
  /** Files' blobs: fetch each chunk from GET /api/blobs/:id/:idx. */
  blobs: { id: string; chunks: number; size: number }[];
}

/**
 * GET /api/account/recovery (decisions §48): whether the account has a
 * recovery key, and whether it opens the current vault key.
 */
export interface RecoveryStatus {
  /** The recovery key's public key, which a re-key seals the new vault key to. null: none set. */
  publicKey: string | null;
  /** The voucher for `publicKey` (decisions §56). null or absent: none. */
  voucher?: string | null;
  /** The epoch its sealed copy is for; behind keyEpoch means it opens an old key only. */
  epoch: number | null;
  keyEpoch: number;
}

/** PUT /api/account/recovery: set or replace the recovery key. */
export interface SetRecoveryRequest {
  /** The passphrase's proof: a device token alone can't replace it. */
  authProof: string;
  publicKey: string;
  wrappedPrivateKey: string;
  sealed: string;
  epoch: number;
  recoveryHash: string;
  /** For `publicKey`, under the vault key of `epoch` (decisions §56). */
  voucher?: string;
}

/** POST /api/recovery/open: what a recovery key needs to open the vault key. */
export interface RecoveryOpenRequest {
  email: string;
  /** `recoveryProofOf(recoveryKey)`, never the key. */
  recoveryProof: string;
}

export interface RecoveryOpenResponse {
  userId: string;
  kdfSalt: string;
  kdf?: string | null;
  keyEpoch: number;
  publicKey: string;
  wrappedPrivateKey: string;
  sealed: string;
  epoch: number;
}

/**
 * POST /api/recovery/reset: a new passphrase for the account, proven by the
 * recovery key, and this device enrolled into it.
 */
export interface RecoveryResetRequest {
  email: string;
  recoveryProof: string;
  /** The vault key, wrapped under the new passphrase. */
  wrappedVaultKey: string;
  /** The KDF of the passphrase it is wrapped under; PBKDF2 when absent. */
  kdf?: string | null;
  /** Proof hash for the new passphrase. */
  authHash: string;
  /** The epoch the vault key is from; refused if the account has moved on. */
  keyEpoch: number;
  deviceName: string;
  platform: Platform;
  /** Revoke every other device too: the ones that were lost. */
  revokeOtherDevices?: boolean;
}

/** POST /api/signin: this device into an existing account, with no other device at hand. */
export interface SigninRequest {
  email: string;
  /** The passphrase's proof (`openVault(passphrase, kdfSalt, kdf).authProof`), never the passphrase. */
  authProof: string;
  deviceName: string;
  platform: Platform;
}

export interface PairRequest {
  code: string;
  deviceName: string;
  platform: Platform;
}

/** Returned by bootstrap and pair. `kdfSalt` is public; the passphrase is not. */
export interface Credentials {
  userId: string;
  deviceId: string;
  token: string;
  kdfSalt: string;
  /** How the passphrase becomes keys: `ARGON2ID` in @clipsync/crypto, or null for PBKDF2. Absent from servers before §66. */
  kdf?: string | null;
  /**
   * The account's vault key, sealed under the passphrase. null on an account
   * that predates it -- the first device to unlock writes it.
   */
  wrappedVaultKey: string | null;
  /**
   * True when this call created the account. The caller uses it to decide
   * between a fresh random vault key and the one implied by the old
   * passphrase-derived scheme.
   */
  createdAccount?: boolean;
  /**
   * The account's current vault key epoch. Optional because credentials
   * stored by older clients lack it; read it as 0 when absent.
   */
  keyEpoch?: number;
}

/**
 * Write the wrapped vault key: the first wrap (new or migrated account), or a
 * passphrase change.
 */
export interface PutVaultKeyRequest {
  wrappedVaultKey: string;
  /** The KDF of the passphrase it is wrapped under; PBKDF2 when absent. */
  kdf?: string | null;
  /** authHashOf() the proof for the passphrase this key is now wrapped under. */
  authHash: string;
  /**
   * Proof of the *current* passphrase. Required to replace a key that is
   * already set; a device holding only the vault key cannot produce it.
   */
  authProof?: string;
  /**
   * The epoch of the key being re-wrapped. When set, the write lands only if
   * the vault is still at it, so a passphrase change racing a re-key cannot
   * put the old key back (409 stale_epoch).
   */
  keyEpoch?: number;
}

/** Register the passphrase proof on an account that predates it. */
export interface ClaimVaultAuthRequest {
  authHash: string;
}

export interface ClaimVaultAuthResponse {
  /** false when this same hash was already registered. */
  claimed: boolean;
}

export interface VaultKeyResponse {
  kdfSalt: string;
  kdf?: string | null;
  wrappedVaultKey: string | null;
  /** The epoch `wrappedVaultKey` belongs to. */
  keyEpoch: number;
}

/* ------------------------- device keys and re-key ------------------------ */

export interface SetDeviceKeyRequest {
  /** Raw P-256 point, base64url. */
  publicKey: string;
  /** For `publicKey`, under the vault key of `epoch` (decisions §56). */
  voucher?: string;
  /** Required with `voucher`, which is kept only if this is the current epoch. */
  epoch?: number;
}

/** This device's sealed copy of the current vault key, if one was made. */
export interface SealedVaultKeyResponse {
  epoch: number;
  /** "d2." envelope, or null when the re-key did not seal one for this device. */
  sealed: string | null;
  /**
   * Its copies from the re-keys before, oldest first, for a device that missed
   * some. Absent from a server that keeps only the last.
   */
  earlier?: { epoch: number; sealed: string }[];
}

export interface SealedKeyEntry {
  deviceId: string;
  sealed: string;
  /** The device's public key vouched for under the new key, if the old one's checked out. */
  voucher?: string;
}

/**
 * Move the account to a fresh vault key. Only a passphrase holder can: the
 * request carries the current passphrase's proof, like a passphrase change.
 */
export interface RotateVaultRequest {
  /** The epoch being retired. Refused if the account has moved on. */
  fromEpoch: number;
  authProof: string;
  /** Proof hash for the passphrase the new key is wrapped under. */
  authHash: string;
  /** The new vault key, wrapped under the passphrase. */
  wrappedVaultKey: string;
  /** The new vault key sealed to each device that should keep reading. */
  sealedKeys: SealedKeyEntry[];
  /**
   * The new vault key sealed to the account's recovery key (decisions §48),
   * from `sealForRecovery`. Required when the account has one: a re-key that
   * left it behind would leave it opening nothing.
   */
  recoverySealed?: string;
  /** The recovery key vouched for under the new key, if the old voucher checked out. */
  recoveryVoucher?: string;
}

export interface RotateVaultResponse {
  epoch: number;
  /** Active devices that got no sealed copy: they must be enrolled again. */
  unsealed: string[];
}

export interface ReencryptItem {
  id: string;
  /** The epoch the clip is stored under now; the write is refused otherwise. */
  fromEpoch: number;
  envelope: string;
  contentHash: string;
}

export interface ReencryptClipsRequest {
  items: ReencryptItem[];
}

export interface ReencryptClipsResponse {
  updated: number;
  epoch: number;
}

/** GET /api/account/plan: what this account's plan allows, and the devices it has. */
export interface AccountPlan {
  name: string;
  /** null: no limit of the plan's own. */
  maxDevices: number | null;
  /** Active devices now. */
  devices: number;
  textTtlDays: number;
  fileTtlDays: number;
  /** false: text and images only. */
  files: boolean;
  /** Bytes of encrypted files held at once; null for no limit of the plan's own. */
  storageBytes: number | null;
  /** Clips that may be pinned at once; null for no cap. Absent from servers before pin caps. */
  maxPins?: number | null;
  /** Pinned clips now. Absent from servers before pin caps. */
  pins?: number;
}

/** What an account has paid for, on a server with billing. */
export interface AccountPurchase {
  kind: "yearly" | "lifetime";
  /** `past_due`: a renewal failed and is being tried again. */
  status: string;
  /** End of the time paid for; null for a lifetime purchase. */
  endsAt: number | null;
  renews: boolean;
}

/**
 * GET /api/billing: what this account can buy and has bought. No route here
 * answers it: a server that sells plans adds one of its own (decisions §71).
 */
export interface AccountBilling {
  offers: { id: string; label: string; price: string }[];
  purchase: AccountPurchase | null;
  /** Where the buyer finds invoices, the payment method and cancelling; null with nothing bought. */
  manageUrl: string | null;
}

/** POST /api/billing/checkout: the page to pay on. */
export interface CheckoutRequest {
  offer: string;
}
export interface CheckoutResponse {
  url: string;
}

/** PATCH /api/devices/:id */
export interface RenameDeviceRequest {
  name: string;
}

export interface WhoAmI {
  userId: string;
  /** The account's address; null when it has none. Absent from servers before accounts had one. */
  email?: string | null;
  deviceId: string;
  deviceName: string;
  platform: Platform;
  kdfSalt: string;
  kdf?: string | null;
  wrappedVaultKey: string | null;
  keyEpoch: number;
}

export interface PairCodeResponse {
  code: string;
  expiresAt: number;
}

export interface CreateClipRequest {
  type: ClipType;
  envelope: string;
  contentHash: string;
  size: number;
  /** The epoch of the key that encrypted it. Omitted by older clients: 0. */
  keyEpoch?: number;
  /** Image and file clips: the blob, fully uploaded, that holds the bytes. */
  blobId?: string;
}

/** Reserve room for an encrypted blob before uploading its chunks. */
export interface CreateBlobRequest {
  chunks: number;
  /** Total ciphertext bytes across all chunks. */
  bytes: number;
  /**
   * The clip it is for, so a plan that syncs no files can refuse one before
   * a byte is uploaded. Older clients send none, and are refused when the
   * clip is created instead.
   */
  type?: "image" | "file";
}

export interface CreateBlobResponse {
  id: string;
}

/** This month's R2 use against the Worker's budget. */
export interface BlobUsageResponse {
  /** UTC calendar month, `YYYY-MM`. */
  month: string;
  storedBytes: number;
  storageBudgetBytes: number;
  classA: number;
  classABudget: number;
  classB: number;
  classBBudget: number;
  /**
   * The calling account's share under its plan; a null budget means the
   * plan sets none of its own. Absent from servers older than plans.
   */
  account?: {
    plan: string;
    storedBytes: number;
    storageBytes: number | null;
    classA: number;
    classABudget: number | null;
    classB: number;
    classBBudget: number | null;
  };
}

export interface CreateClipResponse {
  id: string;
  createdAt: number;
  /** True when the server recognised this as a repeat of the newest clip. */
  deduped: boolean;
}

export interface ListClipsResponse {
  clips: Clip[];
  /**
   * Pass back as `?before=` to page further into history. Opaque: currently
   * `<createdAt>.<id>`, so clips sharing a millisecond are not skipped.
   * Workers before that sent a bare timestamp.
   */
  nextCursor: string | number | null;
}

/* --------------------------- device linking ---------------------------- */

export interface LinkRequest {
  /** Joining device's ephemeral ECDH public key, raw point, base64url. */
  publicKey: string;
  deviceName: string;
  platform: Platform;
}

export interface LinkRequestResponse {
  linkId: string;
  /** Proves ownership of the request when claiming. Shown to nobody else. */
  pickupToken: string;
  expiresAt: number;
}

export interface LinkStatusResponse {
  linkId: string;
  publicKey: string;
  deviceName: string;
  platform: Platform;
  createdAt: number;
  expiresAt: number;
}

export interface LinkApproveRequest {
  approverPublicKey: string;
  /** AES-GCM envelope of the vault passphrase under the ECDH shared key. */
  wrappedSecret: string;
}

export type LinkClaimResponse =
  | { status: "pending" }
  | {
      status: "approved";
      approverPublicKey: string;
      wrappedSecret: string;
      credentials: Credentials;
    };

/* ------------------------- scan-to-join invites ------------------------ */

export interface CreateInviteRequest {
  /** Vault key sealed under a key derived from the QR secret. */
  sealedVaultKey: string;
  /** SHA-256 of the QR secret, so the id alone cannot enrol a device. */
  proofHash: string;
}

export interface CreateInviteResponse {
  inviteId: string;
  expiresAt: number;
}

export interface ClaimInviteRequest {
  /** SHA-256 of the QR secret. The secret itself never leaves the scanner. */
  proof: string;
  deviceName: string;
  platform: Platform;
}

export interface ClaimInviteResponse {
  sealedVaultKey: string;
  credentials: Credentials;
}

export interface TicketResponse {
  ticket: string;
  expiresAt: number;
}

export interface ApiError {
  error: string;
  message: string;
}

/* ------------------------------------------------------------------ */
/* Sync events (Durable Object -> clients)                             */
/* ------------------------------------------------------------------ */

export type SyncEventType =
  | "clip.created"
  | "clip.bumped"
  | "clip.deleted"
  | "clip.pinned"
  | "vault.rotated"
  | "device.connected"
  | "device.disconnected"
  | "device.revoked";

interface SyncEventBase {
  version: typeof PROTOCOL_VERSION;
  eventId: string;
  /** Device that caused the event. Receivers MUST ignore their own events. */
  origin: string;
  timestamp: number;
}

export interface ClipCreatedEvent extends SyncEventBase {
  type: "clip.created";
  clip: Clip;
}

/**
 * An existing clip was copied again, so it moves back to the top.
 *
 * Carries the whole clip because receivers need to do exactly what they do for
 * a new one -- a device that re-copies an old clip still expects it on its
 * other devices' clipboards.
 */
export interface ClipBumpedEvent extends SyncEventBase {
  type: "clip.bumped";
  clip: Clip;
}

export interface ClipDeletedEvent extends SyncEventBase {
  type: "clip.deleted";
  clipId: string;
}

export interface ClipPinnedEvent extends SyncEventBase {
  type: "clip.pinned";
  clipId: string;
  pinned: boolean;
}

/**
 * The account moved to a new vault key. Fetch this device's sealed copy; a
 * device that was not given one (revoked, or never registered a key) cannot.
 */
export interface VaultRotatedEvent extends SyncEventBase {
  type: "vault.rotated";
  epoch: number;
}

export interface DevicePresenceEvent extends SyncEventBase {
  type: "device.connected" | "device.disconnected";
  deviceId: string;
  deviceName: string;
}

/** Another device was signed out, by `origin`. The device itself gets a `revoked` frame instead. */
export interface DeviceRevokedEvent extends SyncEventBase {
  type: "device.revoked";
  deviceId: string;
  deviceName: string;
  /** The name of the device that did it. */
  byName: string;
}

export type SyncEvent =
  | ClipCreatedEvent
  | ClipBumpedEvent
  | ClipDeletedEvent
  | ClipPinnedEvent
  | VaultRotatedEvent
  | DevicePresenceEvent
  | DeviceRevokedEvent;

/**
 * Client -> server over the sync socket. Deliberately tiny: the server answers
 * the keepalive from the Durable Object hibernation auto-responder, so a ping
 * never wakes the object.
 */
export type ClientMessage = { type: "ping" };

export const PING_FRAME = JSON.stringify({ type: "ping" });

/**
 * Close code the server uses when it drops a revoked device's socket. In the
 * 4000-4999 range reserved for applications, so a client can tell "you were
 * revoked, stop" apart from an ordinary disconnect it should retry.
 *
 * Clients should also act on the `revoked` frame sent just before the close:
 * a close event is not reliably observable (see SyncRoom.disconnect).
 */
export const REVOKED_CLOSE_CODE = 4001;

/** Server -> client control frames that are not domain events. */
export type ServerMessage =
  | SyncEvent
  | { type: "pong" }
  | { type: "ready"; deviceId: string; connected: string[] }
  /** This device was revoked. The socket closes next; do not reconnect. */
  | { type: "revoked" };

export function isSyncEvent(msg: ServerMessage): msg is SyncEvent {
  return msg.type !== "pong" && msg.type !== "ready" && msg.type !== "revoked";
}
