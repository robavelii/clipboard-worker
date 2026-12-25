/**
 * Thin typed client for the ClipSync Worker API.
 *
 * Shared by the desktop agent and the web UI so the two cannot drift. Uses
 * nothing but `fetch` and `URL`, so it runs in Node and the browser alike.
 */

import { AGENT_VERSION_HEADER } from "@clipsync/protocol";
import type {
  SignupInfo,
  AccountBilling,
  AccountPlan,
  AdminPassphraseResetRequest,
  RenameDeviceRequest,
  RecoveryOpenRequest,
  RecoveryOpenResponse,
  RecoveryResetRequest,
  RecoveryStatus,
  SetRecoveryRequest,
  AccountExport,
  ApiError,
  BlobUsageResponse,
  Clip,
  CreateBlobRequest,
  CreateBlobResponse,
  CreateClipRequest,
  CreateClipResponse,
  Credentials,
  Device,
  ListClipsResponse,
  MintSignupInviteResponse,
  PairCodeResponse,
  Platform,
  ClaimInviteRequest,
  ClaimVaultAuthRequest,
  ClaimVaultAuthResponse,
  PutVaultKeyRequest,
  CheckoutRequest,
  CheckoutResponse,
  ClaimInviteResponse,
  CreateInviteRequest,
  CreateInviteResponse,
  DeleteAccountRequest,
  RevokeDeviceRequest,
  ReencryptClipsRequest,
  ReencryptClipsResponse,
  ReencryptItem,
  RotateVaultRequest,
  RotateVaultResponse,
  SealedVaultKeyResponse,
  SetDeviceKeyRequest,
  SetEmailRequest,
  SigninRequest,
  SigninSaltResponse,
  SignupRequest,
  TicketResponse,
  VaultKeyResponse,
  WhoAmI,
} from "@clipsync/protocol";
import { clockOffset } from "./clock";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class ApiClient {
  /**
   * The agent's build, sent on every request so the Worker can refuse writes
   * from a release older than it accepts. Set once by the agent at startup;
   * browsers and the tray leave it unset.
   */
  static agentVersion: string | null = null;

  /** How far ahead this clock is, going by the last answer. See ./clock. */
  clockOffsetMs: number | null = null;

  /**
   * @param baseUrl Absolute Worker URL, or "" when the caller is served from
   *   the Worker's own origin (the web UI).
   * @param token Device bearer token. Omitted for the pairing calls.
   * @param fetchImpl Replacement for the global fetch. The desktop app passes
   *   Tauri's, which issues the request from Rust -- its webview origin is
   *   tauri://localhost, so the browser fetch would be a cross-origin call to
   *   an API that intentionally sends no CORS headers.
   */
  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  private url(path: string): string {
    return this.baseUrl ? new URL(path, this.baseUrl).toString() : path;
  }

  private async send(
    path: string,
    init: RequestInit,
    contentType = "application/json",
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("content-type", contentType);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    if (ApiClient.agentVersion) headers.set(AGENT_VERSION_HEADER, ApiClient.agentVersion);

    const askedAt = Date.now();
    const res = await this.fetchImpl(this.url(path), { ...init, headers });
    this.clockOffsetMs = clockOffset(res.headers.get("date"), askedAt, Date.now());

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as ApiError | null;
      throw new ApiRequestError(
        res.status,
        body?.error ?? "error",
        body?.message ?? `${res.status} ${res.statusText}`,
      );
    }
    return res;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    return (await (await this.send(path, init)).json()) as T;
  }

  bootstrap(
    adminSecret: string,
    deviceName: string,
    platform: Platform,
  ): Promise<Credentials> {
    return this.request("/api/auth/bootstrap", {
      method: "POST",
      body: JSON.stringify({ adminSecret, deviceName, platform }),
    });
  }

  /** This account as the server holds it: ciphertext and metadata (decisions §46). */
  exportAccount(): Promise<AccountExport> {
    return this.request("/api/account/export");
  }

  /** Mail a code to the address this account is to have. */
  requestEmailCode(email: string): Promise<{ ok: boolean }> {
    return this.request("/api/account/email/code", { method: "POST", body: JSON.stringify({ email }) });
  }

  /** Set this account's address, with the mailed code and the passphrase's proof. */
  setEmail(body: SetEmailRequest): Promise<{ ok: boolean; email: string }> {
    return this.request("/api/account/email", { method: "PUT", body: JSON.stringify(body) });
  }

  /** Whether this account has a recovery key, and which vault key it opens (decisions §48). */
  recoveryStatus(): Promise<RecoveryStatus> {
    return this.request("/api/account/recovery");
  }

  /** Set or replace the recovery key, with the passphrase's proof. */
  setRecovery(body: SetRecoveryRequest): Promise<{ ok: boolean }> {
    return this.request("/api/account/recovery", { method: "PUT", body: JSON.stringify(body) });
  }

  /** Remove the recovery key, with the passphrase's proof. */
  removeRecovery(authProof: string): Promise<{ ok: boolean }> {
    return this.request("/api/account/recovery", { method: "DELETE", body: JSON.stringify({ authProof }) });
  }

  /** What a recovery key needs to open the vault key; no device needed. */
  recoveryOpen(body: RecoveryOpenRequest): Promise<RecoveryOpenResponse> {
    return this.request("/api/recovery/open", { method: "POST", body: JSON.stringify(body) });
  }

  /** A new passphrase proven by the recovery key, and this device enrolled. */
  recoveryReset(body: RecoveryResetRequest): Promise<Credentials> {
    return this.request("/api/recovery/reset", { method: "POST", body: JSON.stringify(body) });
  }

  /** Mail a code that confirms deleting this account, to its address. */
  requestDeletionCode(): Promise<{ ok: boolean }> {
    return this.request("/api/account/deletion-code", { method: "POST" });
  }

  /** Delete this account and everything in it, for good. */
  deleteAccount(body: DeleteAccountRequest): Promise<{ ok: boolean }> {
    return this.request("/api/account", { method: "DELETE", body: JSON.stringify(body) });
  }

  /** How this server takes new accounts: by mailed code (`open`) or only by invite. */
  signupInfo(): Promise<SignupInfo> {
    return this.request("/api/signup");
  }

  /** Ask for a signup code by mail; the server answers the same whether or not one went out. */
  signupEmail(email: string): Promise<{ ok: boolean }> {
    return this.request("/api/signup/email", { method: "POST", body: JSON.stringify({ email }) });
  }

  /** Make an account and this device, with a mailed code or an admin's invite (decisions §45). */
  signup(body: SignupRequest): Promise<Credentials> {
    return this.request("/api/signup", { method: "POST", body: JSON.stringify(body) });
  }

  /** An invite for one signup, for the holder of the admin secret. */
  mintSignupInvite(adminSecret: string): Promise<MintSignupInviteResponse> {
    return this.request("/api/signup/invites", { method: "POST", body: JSON.stringify({ adminSecret }) });
  }

  /** The salt to derive a sign-in proof with. */
  signinSalt(email: string): Promise<SigninSaltResponse> {
    return this.request("/api/signin/salt", { method: "POST", body: JSON.stringify({ email }) });
  }

  /** Enrol this device with the email and the passphrase's proof. */
  signin(body: SigninRequest): Promise<Credentials> {
    return this.request("/api/signin", { method: "POST", body: JSON.stringify(body) });
  }

  pair(
    code: string,
    deviceName: string,
    platform: Platform,
  ): Promise<Credentials> {
    return this.request("/api/devices/pair", {
      method: "POST",
      body: JSON.stringify({ code, deviceName, platform }),
    });
  }

  me(): Promise<WhoAmI> {
    return this.request("/api/auth/me");
  }

  vaultKey(): Promise<VaultKeyResponse> {
    return this.request("/api/vault/key");
  }

  /** Write the wrapped vault key: the first wrap, or a passphrase change. */
  putVaultKey(body: PutVaultKeyRequest): Promise<{ ok: boolean }> {
    return this.request("/api/vault/key", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  /** Register the passphrase proof on an account that predates it. */
  claimVaultAuth(authHash: string): Promise<ClaimVaultAuthResponse> {
    return this.request("/api/vault/auth", {
      method: "POST",
      body: JSON.stringify({ authHash } satisfies ClaimVaultAuthRequest),
    });
  }

  pairCode(): Promise<PairCodeResponse> {
    return this.request("/api/devices/pair-code", { method: "POST" });
  }

  devices(): Promise<{ devices: Device[] }> {
    return this.request("/api/devices");
  }

  renameDevice(id: string, name: string): Promise<{ ok: boolean; name: string }> {
    return this.request(`/api/devices/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name } satisfies RenameDeviceRequest),
    });
  }

  /** Reset the passphrase with the admin secret, from this device (decisions §50). */
  adminPassphraseReset(body: AdminPassphraseResetRequest): Promise<{ ok: boolean }> {
    return this.request("/api/account/passphrase-reset", { method: "POST", body: JSON.stringify(body) });
  }

  /** This account's plan and device count (decisions §44). */
  accountPlan(): Promise<AccountPlan> {
    return this.request("/api/account/plan");
  }

  /** What this account can buy and has bought; null on a server without billing (decisions §71). */
  async billing(): Promise<AccountBilling | null> {
    try {
      return await this.request<AccountBilling>("/api/billing");
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) return null;
      throw err;
    }
  }

  /** Start buying an offer; the answer is the page to pay on. */
  checkout(offer: string): Promise<CheckoutResponse> {
    return this.request("/api/billing/checkout", { method: "POST", body: JSON.stringify({ offer } satisfies CheckoutRequest) });
  }

  /** Sign another device out, with the passphrase's proof (decisions §65). See `revokeWithPassphrase`. */
  revokeDevice(id: string, authProof?: string): Promise<{ ok: boolean }> {
    return this.request(`/api/devices/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: JSON.stringify({ authProof } satisfies RevokeDeviceRequest),
    });
  }

  /**
   * Revoke the device this client is signed in as. Resolves once the token
   * no longer works, including when it already did not (a 401), so logging
   * out twice or after a revoke from elsewhere is not an error.
   */
  async revokeSelf(): Promise<void> {
    try {
      await this.request("/api/devices/me", { method: "DELETE" });
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) return;
      throw err;
    }
  }

  createClip(body: CreateClipRequest): Promise<CreateClipResponse> {
    return this.request("/api/clips", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /**
   * @param options.epochBelow Only clips still under a vault key older than
   *   this epoch: what is left to re-encrypt after a re-key.
   */
  listClips(
    limit = 50,
    before?: string | number,
    options: { epochBelow?: number } = {},
  ): Promise<ListClipsResponse> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (before !== undefined && before !== "") qs.set("before", String(before));
    if (options.epochBelow !== undefined) {
      qs.set("epochBelow", String(options.epochBelow));
    }
    return this.request(`/api/clips?${qs}`);
  }

  /** Move clips to the current vault key; see the reencrypt route. */
  reencryptClips(items: ReencryptItem[]): Promise<ReencryptClipsResponse> {
    return this.request("/api/clips/reencrypt", {
      method: "POST",
      body: JSON.stringify({ items } satisfies ReencryptClipsRequest),
    });
  }

  /** Register this device's long-term public key, for re-keys to seal to. */
  setDeviceKey(body: SetDeviceKeyRequest): Promise<{ ok: boolean }> {
    return this.request("/api/devices/me/key", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  /** This device's sealed copy of the current vault key, if one was made. */
  sealedVaultKey(): Promise<SealedVaultKeyResponse> {
    return this.request("/api/vault/sealed");
  }

  /** Delete this device's sealed copies, up to the epoch it holds the key of. */
  forgetSealedKeys(through: number): Promise<{ ok: boolean }> {
    return this.request(`/api/vault/sealed?through=${through}`, { method: "DELETE" });
  }

  rotateVault(body: RotateVaultRequest): Promise<RotateVaultResponse> {
    return this.request("/api/vault/rotate", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /** Every pinned clip, however old; see the list route. */
  listPinned(): Promise<ListClipsResponse> {
    return this.request("/api/clips?pinned=1");
  }

  getClip(id: string): Promise<Clip> {
    return this.request(`/api/clips/${encodeURIComponent(id)}`);
  }

  deleteClip(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/clips/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  createInvite(body: CreateInviteRequest): Promise<CreateInviteResponse> {
    return this.request("/api/invites", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  claimInvite(
    id: string,
    body: ClaimInviteRequest,
  ): Promise<ClaimInviteResponse> {
    return this.request(`/api/invites/${encodeURIComponent(id)}/claim`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  syncTicket(signal?: AbortSignal): Promise<TicketResponse> {
    return this.request("/api/sync/ticket", { method: "POST", signal });
  }

  /** ws:// or wss:// URL carrying a single-use ticket. */
  async syncUrl(signal?: AbortSignal): Promise<string> {
    const { ticket } = await this.syncTicket(signal);
    const url = new URL(
      "/api/sync/ws",
      // Browsers have a location; Node and Workers don't, and need a baseUrl.
      this.baseUrl || (globalThis as { location?: { origin: string } }).location?.origin,
    );
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("ticket", ticket);
    return url.toString();
  }

  pinClip(id: string, pinned: boolean): Promise<{ ok: boolean; pinned: boolean }> {
    return this.request(`/api/clips/${encodeURIComponent(id)}/pin`, {
      method: "POST",
      body: JSON.stringify({ pinned }),
    });
  }

  /* ------------------------------ blobs ------------------------------ */

  /** Reserve room for an encrypted image or file; see /api/blobs. */
  createBlob(body: CreateBlobRequest): Promise<CreateBlobResponse> {
    return this.request("/api/blobs", { method: "POST", body: JSON.stringify(body) });
  }

  async putBlobChunk(id: string, index: number, sealed: Uint8Array): Promise<void> {
    await this.send(
      `/api/blobs/${encodeURIComponent(id)}/${index}`,
      { method: "PUT", body: new Uint8Array(sealed) },
      "application/octet-stream",
    );
  }

  async getBlobChunk(id: string, index: number): Promise<Uint8Array> {
    const res = await this.send(`/api/blobs/${encodeURIComponent(id)}/${index}`, {});
    return new Uint8Array(await res.arrayBuffer());
  }

  deleteBlob(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/blobs/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  /** This month's R2 use against the Worker's free-tier budget. */
  blobUsage(): Promise<BlobUsageResponse> {
    return this.request("/api/blobs/usage");
  }
}
