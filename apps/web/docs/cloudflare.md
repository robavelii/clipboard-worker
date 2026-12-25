---
title: Deploy to Cloudflare
description: Run ClipSync on your own Cloudflare account, on Workers, D1, Durable Objects and R2.
---

# Deploy to Cloudflare

This is how `clip.rfh.et` runs: a Worker for the API and web app, a D1 database
for ciphertext history, a Durable Object per account for live sync, and an R2
bucket for encrypted files. It fits Cloudflare's free tiers for personal use.

## Set up

From a checkout of the repository:

```bash
npm ci
npx wrangler login
```

Create the database, and paste the `database_id` it prints into
`apps/worker/wrangler.jsonc`:

```bash
npm run db:create
npm run db:migrate
```

Create the bucket for files. Its name must match `r2_buckets` in
`wrangler.jsonc`:

```bash
npx wrangler r2 bucket create clipsync-blobs
```

Set the admin secret, which enrols the very first device:

```bash
npx wrangler secret put ADMIN_SECRET --config apps/worker/wrangler.jsonc
```

Point it at your hostname: change the `routes` entry in `wrangler.jsonc` to
your own domain on Cloudflare. It binds a custom domain and sets
`workers_dev: false`, so there is one public address, not two. Set
`workers_dev: true` to use the generated `*.workers.dev` address instead.

Then deploy:

```bash
npm run deploy
```

Enrol the first device with `clipsync login --url https://<your host>`.

## Settings

Everything else is in `vars` in `wrangler.jsonc`:

| Variable | Default | |
| --- | --- | --- |
| `SIGNUP` | `open` | `open`: anyone with an email address; `off`: invites only |
| `SIGNUP_PLAN` | `free` | the plan new accounts get |
| `MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT` | | outgoing mail; see [Mail](mail.md) |
| `RELEASES_REPO` | `robavelii/clipboard-worker` | whose GitHub releases `/install.sh` downloads |
| `MIN_AGENT_VERSION` | `v0.0.0` | refuse writes from agent releases older than this |
| `R2_STORAGE_BUDGET_BYTES` | 5 GiB | bytes of files held at once |
| `R2_CLASS_A_BUDGET` | 500,000 | R2 writes a month |
| `R2_CLASS_B_BUDGET` | 5,000,000 | R2 reads a month |

Secrets, set with `npx wrangler secret put <name> --config apps/worker/wrangler.jsonc`:

| Secret | |
| --- | --- |
| `ADMIN_SECRET` | enrols the first device, mints invites |
| `AT_REST_KEY` | protects passphrases if the database is copied; see below |
| `SMTP_USER`, `SMTP_PASSWORD` | mail credentials |

## The at-rest key

Set `AT_REST_KEY` and a copy of the D1 database can't be used to guess
passphrases. Make one, and save it in your password manager, because Cloudflare
won't show it again:

```bash
openssl rand -base64 32
```

Then paste it when asked by:

```bash
npx wrangler secret put AT_REST_KEY --config apps/worker/wrangler.jsonc
```

New sign-ups and passphrase changes are protected at once, and the accounts
already there within the hour. D1's Time Travel can still restore the database
as it was before, for up to 30 days.

Keep a copy of the key somewhere other than the server and its backups. If it is
lost, devices that are unlocked keep syncing, but nobody can sign in, enrol a device with a pairing
code, link or invite, change a passphrase or re-key. Each account then needs its
passphrase reset, with its recovery key or with `clipsync passphrase --reset`
from one of its devices. The key can't be changed later without the same resets.

Database copies made before it was set still hold the unprotected form. If one
may have leaked, change that account's passphrase and
[re-key](passphrase-and-recovery.md#re-keying-after-a-revoke).

## Deploying from CI

To deploy every push to `main`, add a job to your fork's CI that runs, after
the checks pass, `npm run db:migrate` and then `npm run deploy`, the order the
section above uses. It needs two repository secrets (**Settings → Secrets and
variables → Actions**):

- `CLOUDFLARE_API_TOKEN`: a token from the **Edit Cloudflare Workers** template,
  plus **Account → D1 → Edit** for migrations and **Zone → Workers Routes →
  Edit** for the custom domain. Scope it to your account and the Worker's zone.
- `CLOUDFLARE_ACCOUNT_ID`: from the dashboard's Workers & Pages sidebar, or
  `npx wrangler whoami`.

Make deploys on `main` queue rather than cancel each other (a `concurrency`
group with `cancel-in-progress: false`), so one is never cut off between its
migration and the deploy itself.

> [!IMPORTANT]
> Migrations run while the old Worker is still live, so a migration must only
> add: new tables, new columns that are nullable or have a default. A migration
> that breaks the running Worker leaves it broken until the deploy finishes.

## Plans

Each account's limits come from a row in the `plans` table, so changing them
needs no deploy:

```bash
npx wrangler d1 execute clipsync --remote \
  --command "UPDATE users SET plan = 'unlimited' WHERE id = '<account id>'"
```

See [Plans and limits](limits.md) for what each plan allows.
