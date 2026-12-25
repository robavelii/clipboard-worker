/**
 * Argon2id, which WebCrypto does not have: hash-wasm's, compiled from bytes
 * inside its own bundle, so nothing is fetched. Loaded only when an account
 * uses it, and never by the Worker, whose runtime refuses to compile
 * WebAssembly from bytes.
 */

import { argon2id } from "hash-wasm";

/**
 * Fixed for {@link ARGON2ID}, not sent by the server: one that could choose
 * them could ask for a derivation cheap enough to guess against.
 *
 * 64 MiB and 3 passes are RFC 9106's settings for when memory is scarce. One
 * lane rather than its four: WebAssembly runs them in turn, so more would
 * only help whoever has the cores.
 */
const SETTINGS = { memorySize: 64 * 1024, iterations: 3, parallelism: 1, hashLength: 32 } as const;

/** `passphrase` is already normalized (see `openVault`). */
export async function argon2idMaster(passphrase: string, salt: Uint8Array): Promise<ArrayBuffer> {
  const master = await argon2id({ ...SETTINGS, password: passphrase, salt, outputType: "binary" });
  return new Uint8Array(master).buffer;
}
