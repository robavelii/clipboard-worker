/**
 * Stands in for hash-wasm in these tests: workerd compiles no WebAssembly
 * from bytes, and the real Worker never derives anything (decisions §66).
 * Only as slow as PBKDF2 at one round, and different from it. The crypto
 * tests and the end-to-end suite use the real one.
 */
export async function argon2id({ password, salt }: { password: string; salt: Uint8Array }): Promise<Uint8Array> {
  const typed = new TextEncoder().encode(`argon2id:${password}`);
  const key = await crypto.subtle.importKey("raw", typed, "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1 }, key, 256));
}
