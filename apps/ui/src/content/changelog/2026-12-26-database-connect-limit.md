---
id: "11"
slug: "database-connect-limit"
date: "2026-12-26"
title: "Hanging Database Connections Are Replaced"
summary: "When a connection to your database hangs before a query goes out, Ploy now gives it up after about 3 seconds and opens another. Writes are included, because nothing was sent yet."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

A new connection to a database can hang before your query is sent. Until now a write waited for it until its 10 seconds were over, and then failed as possibly applied, although it had never left. **Ploy now replaces a hanging connection** after about 3 seconds.

## What changes for your worker

| When a connection hangs | Before                                     | Now                                                          |
| ----------------------- | ------------------------------------------ | ------------------------------------------------------------ |
| Once                    | A write fails with `503` after 10 seconds  | Answered about 3 seconds late, on another connection         |
| Twice in a row          | A write fails with `503`, possibly applied | Fails with `503` after about 7 seconds, with `notSent: true` |
| After a write was sent  | Fails with `503`, possibly applied         | Same as before                                               |

A write is only sent on the second connection when it is certain that it never went out on the first, so it cannot be applied twice. An error with `notSent: true` means that you can safely repeat the write.

## If you host Ploy yourself

This applies to `DB_STORAGE_MODE=turso-cloud`. If setting up a connection to your database regularly takes longer than about 3 seconds, queries that need a new one now fail. With the default storage mode nothing changes.

---

**[Timeouts and retries →](https://docs.meetploy.com/databases#timeouts-and-retries)** | **[Self-hosting guide →](https://docs.meetploy.com/self-host)**
