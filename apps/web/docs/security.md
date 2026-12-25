---
title: Security model
description: What the encryption protects against, what it does not, and exactly what the server can learn.
---

# Security model

ClipSync is built so that the server stores and relays only what it cannot
read. This page says precisely what that covers, and what it doesn't.

## What is protected

Someone with a copy of your server's database and file storage sees ciphertext
and HMAC tags. They cannot read your clips without your passphrase, so
[how hard it is to guess](#what-is-not-protected) matters. They cannot confirm a
guess at a clip either ("was this clip `hunter2`?"), because a dedupe tag is an
HMAC under a key they don't hold, not a plain digest.

Someone who controls the running server, rather than a copy of its data, can do
more: see [the server's own code](#what-is-not-protected).

## Keys

The **vault key**, 32 random bytes, protects clips: HKDF derives an AES-GCM-256
key for content and an HMAC-SHA256 key for dedupe tags from it. The passphrase
only unlocks it: a slow function over a per-account salt, Argon2id with 64 MiB
of memory, then HKDF to a key-encryption key that wraps the vault key. The
server stores the wrapped form and cannot open it.

Argon2id costs whoever is guessing far more than what came before it,
PBKDF2-SHA256 with 600,000 iterations, because every guess needs the memory. A
passphrase chosen before Argon2id stays on PBKDF2 until you
[change it](passphrase-and-recovery.md#changing-the-passphrase), which can be to
the same one.

A second HKDF output of the passphrase is a **proof**: the server keeps its
SHA-256 and accepts a new wrapped key only from someone who presents it. So a
device that holds the vault key but never knew the passphrase, a phone that
joined by QR, can read but cannot change the passphrase and lock you out.

### The at-rest key

A server can be given a secret of its own, the at-rest key, that is never in the
database. It then stores the wrapped vault key encrypted, and the proof's hash
as an HMAC, so a copy of the database or a backup has nothing to check a guess
at a passphrase against. It is off until the operator sets it: see
[self-hosting](self-host.md#the-at-rest-key) and
[Cloudflare](cloudflare.md#the-at-rest-key).

## Authenticated envelopes

Each clip's ciphertext is bound to your account and to a small header: which
device copied it, when, and what kind of clip it is. The server can read the
header, since it knows those things anyway, but cannot change it or move a
ciphertext into another clip's place. Devices refuse a clip whose header, row
or dedupe tag disagree.

The agent also refuses to apply a clip whose authenticated copy time is more
than ten minutes old, so the server cannot replay an old clip onto your
clipboard as a new copy. A clip stored before authenticated envelopes has no
copy time to check, so it stays in history and is never applied. The server no
longer takes new ones.

## Images and files

Each file has a random key of its own and is encrypted in 1 MiB chunks. Each
chunk is bound to its file, its position and the chunk count, so the server
cannot reorder, splice or truncate a file. The key, name, type, size and SHA-256
live in the clip's envelope, and the downloading device checks the whole file
against that digest. A re-key re-seals only the envelope; the stored chunks are
never rewritten.

## Joining devices

**By QR (invite).** The vault key is sealed under a 256-bit secret that exists
only in the QR and reaches the phone through its camera. The server stores the
ciphertext and a hash of a proof derived from the secret: enough to check who
may claim the invite, not enough to open it. Invites last five minutes and work
once.

**By link.** ECDH over P-256 between the joining device's throwaway key and the
approving device, with both public keys bound into the key derivation, so a
swapped transcript derives a different key and fails closed. The link also
carries a 128-bit secret that goes into the same derivation. The joining
device opens only an approval made with it, so it knows the vault key came
from a device that read its link. The server sees two public keys and a
ciphertext. The twelve-digit fingerprint on both screens is there to catch a
public key swapped on the way, so compare it before you approve. A link that
someone else sends you is their device asking for your clipboard: don't
approve it. Link requests expire in ten minutes; collecting the result works once.

Both secrets travel in the URL's fragment (after `#`), which browsers never
send to a server.

## Tokens

Device tokens are 256-bit random strings, stored only as SHA-256 digests. A
device approved by link gets its token when it collects the approval, and an
approval stops counting if the device that gave it is revoked first.
Pairing codes, invite proofs, link pickups and socket tickets are stored the
same way, and each single-use claim is one conditional write, so two claimants
can't both win. The WebSocket authenticates with a separate single-use ticket
valid for 30 seconds, because a long-lived token in a URL ends up in logs.

Revoking a device invalidates its token at once and closes its socket. Revoking
one from another takes the passphrase, so a stolen token can't sign your other
devices out. The devices that are online are told which one went, and which one
did it.

## Re-keying

Every device has a P-256 device key; the server has only the public half. A
re-key generates a fresh vault key, wraps it under the passphrase, and seals a
copy to each active device's public key and to the recovery key, binding the
device id and key epoch into the derivation, so one device's copy does not open
as another's. Revoked devices get nothing. The server refuses writes under a
key the account has moved past.

The server passes these keys around, so devices don't take its word for them:

- Each public key comes with a **voucher**, a MAC made with a key derived from
  the current vault key. A re-key seals only to keys whose voucher checks out,
  and names the devices it leaves out.
- Each device's copy is sealed with a second key derived from the vault key it
  replaces. A device takes a copy only if it was made by one that held that key.
- The wrapped vault key names its account and epoch, so an outdated one does not
  open as the current one. An account from before this gets that at its next
  passphrase change or re-key.

## The recovery key

32 random bytes, shown once and never sent. It unwraps a private key that each
re-key seals the vault key to, like a device. Using it proves possession to the
server with another derived proof, and re-wraps the same vault key under a new
passphrase.

## Abuse limits

The endpoints anyone can call (first-account bootstrap, pairing, invite claims,
and link requests) are rate-limited per client address, where an IPv6 address
counts as its whole /64. What a signed-in account writes is limited too. Pending
link requests are capped per address, not globally, so no one can lock others
out of linking. Sign-in takes ten attempts an hour for an email address from
one client address, and a hundred from everywhere, whether or not the email
address has an account. Signing up, or changing an account's address, says that
one is taken only to someone who has the code mailed to it, or an invite.

## The web app

The web app is served with a strict Content Security Policy (this origin only,
no inline script or style), refuses to be framed, and sends no referrer. Script
injection is the attack that matters, and those headers are there to stop it.

The browser doesn't store the vault key. It keeps the keys derived from it that
read and write clips, in a form that a page can use but the browser won't give
out, so they can't be copied to another machine by a script or by someone at
the keyboard. Adding or approving a device needs the vault key itself, so the
web app asks for your passphrase each time. Unless you choose to keep ClipSync
open, the keys are deleted within seconds of the tab closing.

This limits what a script in the page can take. It doesn't make one harmless:
while it runs it can read what you can, including a passphrase you type. If a
re-key reaches the browser while it runs, it can take the new key too. The copy
of a new key that the server keeps for a browser is deleted once the browser has
stored the key, so a script that gets in later finds none to open.

Links in clips open only
if they are `http` or `https`. On Cloudflare it also tells browsers to use HTTPS
only; behind your own proxy, add `Strict-Transport-Security` there if everything
else on that host is on HTTPS too.

The web app builds to the same bytes every time, so what a server hands out can
be compared with the source. A job on GitHub does that for `clip.rfh.et` every
six hours. To do it yourself, for any server, check out the commit it runs:

```bash
npm ci && npm run build -w @clipsync/web
node scripts/check-web.mjs https://clip.rfh.et
```

That catches a change made for everyone. It can't catch one served to a single
person; the desktop agent doesn't depend on it.

## What is not protected

- **The server's own code.** The web app's code comes from the server. If the
  server were compromised, it could send you a version that steals your key. The
  agent doesn't have that problem: the documented installer, the program and its
  updates all come from GitHub, and from the release after v0.9.0 an agent
  accepts only updates signed with ClipSync's release key. An installer fetched from a server's own
  `/install.sh` trusts that server.
- **The device itself.** The agent keeps the vault key and its device key in
  `~/.config/clipsync/config.json`, mode 0600, so it can start unattended.
  Anyone who can read that file can read your clipboard directly anyway, so this
  doesn't weaken what the encryption is for, but local compromise is game over.
  Set `CLIPSYNC_PASSPHRASE` in the service's environment instead if you'd rather
  keep keys out of the file.
- **Metadata.** The server learns what it can't avoid: how many clips you make,
  when, from which device, their type, and roughly how large they are.
- **A revoked device's old key.** Revoking cuts a device off but it keeps the
  key it had. [Re-key](passphrase-and-recovery.md#re-keying-after-a-revoke) after
  revoking a device you don't trust.
- **The admin secret.** Whoever holds it can make the first account, mint
  invites, and, together with one of your enrolled devices, reset your
  passphrase. It cannot read clips.
- **Weak passphrases, on a server without an at-rest key.** The server keeps the
  salt, the wrapped vault key and the proof's hash. Without
  [an at-rest key](#the-at-rest-key), whoever steals the database can guess
  passphrases offline, and Argon2id only slows that down.
  Someone who takes the server's settings as well as its database can guess
  either way. ClipSync suggests a strong passphrase and refuses weak new ones,
  but doesn't stop an account from before that using what it has:
  [change it](passphrase-and-recovery.md#changing-the-passphrase) if it's short.
- **Older clips.** Clips stored before authenticated envelopes carry no header
  until a re-key re-encrypts them.
