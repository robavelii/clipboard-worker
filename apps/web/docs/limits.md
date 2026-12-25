---
title: Plans and limits
description: How long clips live, how big they can be, and what each plan allows.
---

# Plans and limits

## Retention

| Clip | Kept for | Unless |
| --- | --- | --- |
| Text | 30 days | pinned |
| Images and files | 7 days | pinned |

An hourly job deletes expired clips everywhere, files included. Clipboard
history collects tokens and passwords whether you intend it to or not, so the
default is to forget.

Identical content is stored once. Copying something you copied last week moves
that clip back to the top instead of adding a second one, so history does not fill
with duplicates.

## Sizes

| | Limit |
| --- | --- |
| A text clip | 256 KiB of ciphertext |
| An image or file | 25 MB |
| An image applied to another clipboard | 5 MB (bigger ones wait in history) |
| Files in one copy | 10 |

## Plans

Each account has a plan: a row in the `plans` table that can set limits of
its own inside the server's budgets. A plan can limit:

| Limit | Column |
| --- | --- |
| Devices | `max_devices` |
| How long unpinned text is kept | `text_ttl_days` (default 30) |
| How long unpinned images and files are kept | `file_ttl_days` (default 7) |
| Whether files other than images sync | `files` |
| Pinned clips at once | `max_pins` |
| Clips kept, not counting pins | `max_clips` |
| Bytes of clip text kept, encrypted, not counting pins | `clip_bytes` |
| Bytes of files held | `storage_bytes` |
| Uploads and downloads a month | `class_a`, `class_b` |

An empty column means no limit of the plan's own. A server starts with
`unlimited`, which sets none, and `free`. New signups get the plan named by
`SIGNUP_PLAN` (`CLIPSYNC_SIGNUP_PLAN` for `clipsync serve`). `free` starts as:

| | `free` |
| --- | --- |
| Devices | 3 |
| Unpinned text, images and files kept | 7 days |
| Files other than images | not synced |
| Images held | 50 MB |
| Clips kept, not counting pins | 5,000, and 25 MB of text |
| Uploads and downloads a month | 2,000 and 20,000 |

An operator can change these, so a server's own numbers are the ones in
**Settings → Plan**.

A clip keeps the expiry it was written with: moving to another plan changes
how long new clips live, not old ones. Pinned clips never expire, which is
why a plan with short history can also cap how many are pinned; unpin one to
pin another. A device past the plan's limit keeps working, but no new one can
join until one is removed.

**Settings → Plan** in the web app shows yours, with how much of each you have
used this month. `clipsync status` shows the server's budgets.

Past `max_clips` or `clip_bytes`, an account's own oldest unpinned clips are
deleted. They are counted every 50 copies, so there can be a few more for a
while. Pinned clips stay, but have to fit the same two numbers on their own:
past them, a new pin is refused.

An account can write 120 clips a minute, from all its devices together. Past
that the server answers 429, and the agent tries again by itself.

When an account is at its storage limit, its own oldest unpinned files are
deleted to make room for a new one. One account's upload never removes another
account's files. A new file is refused only when there is nothing of yours left
to delete.

## The server's budget

On Cloudflare the server holds files in R2, which has no spending cap of its
own. So the server counts every billed operation before making it and stays
inside a budget it is given, half R2's free tier by default:

| | Free tier | Budget | Past it |
| --- | --- | --- | --- |
| Storage | 10 GB-month | 5 GB held at any moment | the uploader's oldest unpinned files make room |
| Uploads | 1 million a month | 500,000 a month | refused until the 1st |
| Downloads | 10 million a month | 5 million a month | refused until the 1st |

A self-hosted server on disk has only the storage limit (`--storage`). See
[Configuration](configuration.md#server).
