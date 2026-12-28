---
id: "10"
slug: "local-ploy-auth"
date: "2026-12-25"
title: "Ploy Auth Works Locally in Next.js"
summary: "ploy dev now serves the sign-in pages, callbacks, and cookies of Ploy Auth on your Next.js app's own address, without a rewrite. Local setups also start with the sign-up settings from ploy.yaml."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

In a Next.js project, `ploy dev` answered `/_ploy/auth/*` with `404`, so the hosted sign-in page and `protect()` only worked after you deployed or added a rewrite by hand. It also ignored the sign-up settings in `ploy.yaml`. **Ploy Auth now works locally** the way it does in production.

## Sign in on your app's own address

Keep `initPloyForDev()` in `next.config` and start the app:

```bash
ploy dev
# http://localhost:3000/_ploy/auth/sign-in
```

The hosted pages, sign-in callbacks, session cookies, and links in local emails all use the address you open, on any port. If you added a rewrite for `/_ploy/auth`, you can delete it. Production builds are unchanged.

[Auth hooks](https://docs.meetploy.com/auth/hooks#nextjs) exported from `ploy.ts` run locally too. Before, an app without a queue, workflow, cron trigger, or received email could not sign anyone up under `ploy dev`.

## Start with the settings in ploy.yaml

```yaml
auth:
  binding: AUTH_DB
  allow_signups: false
  require_email_verification: false
```

| Local database                               | What it gets                                                       |
| -------------------------------------------- | ------------------------------------------------------------------ |
| New                                          | The values from `ploy.yaml`. Sign-up is open if you leave them out |
| Existing, auth settings never changed        | The values from `ploy.yaml`, once                                  |
| Existing, auth settings changed in dashboard | Your settings stay                                                 |
| From before November 2026                    | Its settings stay. Change them in the dev dashboard                |

After the first run, the dev dashboard decides, as in production. Local accounts are kept in every case.

## Write ploy.yaml your way

`@meetploy/nextjs` now reads `ploy.yaml` with the same parser as the CLI. `auth: { binding: AUTH_DB }` on one line, quotes, comments, `extends`, and `ploy dev -c <file>` all work.

If a quoted name or a comment behind a name led to a local database, cache, or store called exactly that, your app now uses the plain name and starts with an empty one.

---

**[Local auth docs →](https://docs.meetploy.com/auth#local-development)** | **[Next.js auth guide →](https://docs.meetploy.com/start/auth)**
