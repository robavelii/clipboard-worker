import { describe, expect, it } from "vitest";
import {
  createLinkKeypair,
  createLinkSecret,
  fingerprint,
  LinkError,
  openFromDevice,
  sealToDevice,
} from "../src/link";

const SECRET = "correct horse battery staple";
/** The one in the joining device's link. */
const LINK = createLinkSecret();

describe("device linking", () => {
  it("transfers a secret end to end", async () => {
    const joiner = await createLinkKeypair();
    const { envelope, approverPublicKey } = await sealToDevice(
      joiner.publicKey,
      SECRET,
      LINK,
    );
    expect(await openFromDevice(joiner, approverPublicKey, envelope, LINK)).toBe(
      SECRET,
    );
  });

  it("never puts the secret on the wire", async () => {
    const joiner = await createLinkKeypair();
    const { envelope } = await sealToDevice(joiner.publicKey, SECRET, LINK);
    expect(envelope).not.toContain(SECRET);
    expect(envelope.startsWith("l2.")).toBe(true);
  });

  it("uses a fresh ephemeral key per approval", async () => {
    const joiner = await createLinkKeypair();
    const a = await sealToDevice(joiner.publicKey, SECRET, LINK);
    const b = await sealToDevice(joiner.publicKey, SECRET, LINK);
    expect(a.approverPublicKey).not.toBe(b.approverPublicKey);
    expect(a.envelope).not.toBe(b.envelope);
  });

  /**
   * The attack the design exists to stop: a malicious server hands the
   * approver its own public key instead of the joining device's, so it can
   * read the secret and re-seal it. The joining device must fail closed.
   */
  it("fails when the server substitutes the joiner's public key", async () => {
    const joiner = await createLinkKeypair();
    const attacker = await createLinkKeypair();

    const intercepted = await sealToDevice(attacker.publicKey, SECRET, LINK);

    await expect(
      openFromDevice(joiner, intercepted.approverPublicKey, intercepted.envelope, LINK),
    ).rejects.toBeInstanceOf(LinkError);
  });

  it("fails when the approver's public key is swapped in transit", async () => {
    const joiner = await createLinkKeypair();
    const impostor = await createLinkKeypair();
    const { envelope } = await sealToDevice(joiner.publicKey, SECRET, LINK);

    await expect(
      openFromDevice(joiner, impostor.publicKey, envelope, LINK),
    ).rejects.toBeInstanceOf(LinkError);
  });

  it("rejects a tampered envelope", async () => {
    const joiner = await createLinkKeypair();
    const { envelope, approverPublicKey } = await sealToDevice(
      joiner.publicKey,
      SECRET,
      LINK,
    );
    const broken = `${envelope.slice(0, -4)}AAAA`;
    await expect(
      openFromDevice(joiner, approverPublicKey, broken, LINK),
    ).rejects.toBeInstanceOf(LinkError);
  });

  it("rejects a malformed envelope", async () => {
    const joiner = await createLinkKeypair();
    const { approverPublicKey } = await sealToDevice(joiner.publicKey, SECRET, LINK);
    await expect(
      openFromDevice(joiner, approverPublicKey, "nonsense", LINK),
    ).rejects.toBeInstanceOf(LinkError);
  });
});

describe("the link's secret", () => {
  it("is 128 random bits", () => {
    expect(createLinkSecret()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(createLinkSecret()).not.toBe(createLinkSecret());
  });

  it("is needed to make an approval the joining device accepts", async () => {
    const joiner = await createLinkKeypair();
    const made = await sealToDevice(joiner.publicKey, SECRET, createLinkSecret());
    await expect(
      openFromDevice(joiner, made.approverPublicKey, made.envelope, LINK),
    ).rejects.toBeInstanceOf(LinkError);
  });

  it("can't be left out, or claimed to have been used", async () => {
    const joiner = await createLinkKeypair();
    const made = await sealToDevice(joiner.publicKey, SECRET, null);
    expect(made.envelope.startsWith("l1.")).toBe(true);
    for (const envelope of [made.envelope, made.envelope.replace(/^l1/, "l2")]) {
      await expect(
        openFromDevice(joiner, made.approverPublicKey, envelope, LINK),
      ).rejects.toBeInstanceOf(LinkError);
    }
  });
});

describe("fingerprints", () => {
  it("are twelve digits, and depend on the link's secret", async () => {
    const { publicKey } = await createLinkKeypair();
    const code = await fingerprint(publicKey, LINK);
    expect(code).toMatch(/^\d{4}-\d{4}-\d{4}$/);
    expect(await fingerprint(publicKey, LINK)).toBe(code);
    expect(await fingerprint(publicKey, createLinkSecret())).not.toBe(code);
  });

  it("stay six digits for a device that shows six", async () => {
    // From a release before the secret: what its own screen says for this key.
    const { publicKey } = await createLinkKeypair();
    expect(await fingerprint(publicKey, null)).toMatch(/^\d{3}-\d{3}$/);
  });

  it("differs between keys", async () => {
    const a = await createLinkKeypair();
    const b = await createLinkKeypair();
    expect(await fingerprint(a.publicKey, LINK)).not.toBe(
      await fingerprint(b.publicKey, LINK),
    );
  });
});
