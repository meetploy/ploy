---
name: local-test-environment
description: Launch an isolated local UI/API with seeded email/password login, fresh signup invites, local Ploy Git source storage, and MinIO deployment storage. Use for dashboard testing, screenshots, signup/login checks, and local agent setup without GitHub or customer data.
---

# Local test environment

Run every command from the repository root. Use this workflow instead of `pnpm setup`: the old setup command resets the shared database and Docker volumes. Never run it against a stack another agent owns.

## Start

Requirements: Node.js 22+, pnpm, Git, and a running **local** Docker engine. In a new worktree, run `pnpm install --frozen-lockfile` first. Worktrees belong under `/tmp`, not inside the repository.

```bash
pnpm local:setup
pnpm local:dev
```

`local:setup` starts dedicated loopback-only Postgres, Redis, and MinIO containers, waits for health checks, creates the `ploy` bucket, builds the API and dashboard dependencies, applies committed migrations, and seeds local fixtures. It does **not** drop databases, reset volumes, use schema push, or touch the shared `ploy` Compose stack. Re-running it restores the fixture login and project, preserving other local data and used-invite history.

`local:dev` runs the API and UI in the foreground. Keep its terminal/job alive during browser tests. Ctrl-C stops both processes. The API is built during setup; rebuild with `pnpm local:setup` and restart after API source changes. UI changes hot-reload.

Open **http://localhost:3002/login** (use `localhost`, not `127.0.0.1`, for browser cookies):

- Email: `admin@example.com`
- Password: `ploy-local-password`
- Organization: `Test Organization` (`test-org-id`), owner role
- Project: `Sample Project` (`test-project-id`)
- Dashboard: `http://localhost:3002/dashboard/test-org-id/test-project-id`

These are public, synthetic, local-only credentials. Never use them on a shared, remote, hosted, or production instance. The seed refuses hosted/production environments and non-loopback database targets. It enables email/password login with a real Better Auth password hash; it does not depend on OAuth, GitHub, email delivery, or a browser login session.

## Signup is intentionally invite-gated

Both the API and signup UI require a valid, unused invite even when `HOSTED=false`. Do not weaken production auth or make invite `555` reusable. Setup prints a **fresh one-use signup URL** with `?code=...`; open that URL and use a synthetic `@example.test` email and a password of at least eight characters. The signup page validates the code and sets the invite cookie automatically. A new account receives its own default organization; in this non-hosted stack email is verified without SMTP.

To create another account after an invite has been consumed:

```bash
pnpm local:invite
```

Use the new printed signup URL. `555` is only a legacy one-use fixture; reseeding does not reset it. Prefer the seeded login for routine screenshots so signup is never a blocker. New signups intentionally still exercise signup rate limits; use the seeded account rather than retrying a blocked signup.

## Storage, without GitHub

The project uses provider `ploy`, backed by Ploy's **local Git storage** under `.local-test/<compose-project>/git/`. Setup creates a real repository with a `main` commit containing `index.html` and `ploy.yaml`. The dashboard receives `CODE_STORAGE_ENABLED=true`, so the Ploy repository workflow is enabled. No GitHub App, GitHub account, Pierre credentials, remote import, or third-party source service is used.

MinIO at `http://127.0.0.1:19000`, bucket `ploy`, is configured for deployment/artifact storage with local-only `minioadmin` credentials. Its console is at `http://localhost:19001`. Ploy Git source storage and S3 deployment artifacts are separate; both are local. This lightweight stack starts **UI/API only**: it does not start the builder, sandbox, internal service, or edge handler, and it does not pretend to have a successful deployment. To test actual builds/runtime, start the additional services with these same local connection settings using a task-specific workflow; never substitute production credentials.

## Verify before using the browser

With `local:dev` running, in another root terminal:

```bash
pnpm local:check
pnpm local:test
```

`local:check` is browser-independent: it verifies password login, session cookies, organization access, no GitHub linkage, invite-required signup, successful signup with a new invite, verified email and organization creation, one-use invite enforcement, seeded Ploy Git content, and the UI login page. It creates synthetic check accounts in the isolated database. It also verifies Git access over the API and uploads/downloads/removes a synthetic object in MinIO. It does not print session cookies or tokens.

`local:test` applies migrations to the separate `ploytest` database in this dedicated Postgres container, then runs the seed, fixture-safety, signup/auth, and local Git regression specs. Auth tests clear their database, so never point them at the seeded `ploy` dashboard database or any shared database. They use the dedicated local Redis, not the shared stack. Do not run the shared database reset/setup command first.

If the browser tool cannot initialize, report that separately: HTTP checks still prove login/signup are ready. Never claim a visual check or screenshot happened when it did not. Screenshots must use only these local synthetic fixtures, in both themes when relevant.

## Isolation and troubleshooting

The Compose project name is derived from the absolute checkout path: separate worktrees do not share volumes. The runner also assigns a dedicated `10.247.x.0/24` subnet, avoiding Docker's exhausted automatic address pools on machines with many agent stacks. If that subnet overlaps another network or VPN, export an unused `PLOY_LOCAL_SUBNET` CIDR before every command; never prune somebody else's Docker networks. Default ports:

| Service          | Port          |
| ---------------- | ------------- |
| UI / API         | 3002 / 4002   |
| Postgres / Redis | 15433 / 16380 |
| MinIO / console  | 19000 / 19001 |

For concurrent stacks, export unique ports **before every `local:*` command** (or keep them exported in the terminal): `PLOY_LOCAL_UI_PORT`, `PLOY_LOCAL_API_PORT`, `PLOY_LOCAL_DB_PORT`, `PLOY_LOCAL_REDIS_PORT`, `PLOY_LOCAL_S3_PORT`, `PLOY_LOCAL_S3_CONSOLE_PORT`. You may set `PLOY_LOCAL_NAME=ploy-local-test-<topic>` to give the stack a stable name. Use the corresponding UI/API URLs printed at setup; cookie origins are configured from those ports.

The runner gives child services a clean environment with only local service endpoints and development credentials. It disables dotenv loading for the API. It refuses app-specific `apps/ui/.env*` files that Next.js would load automatically; use a clean worktree instead of moving/deleting somebody else's config. Do not source `.envrc`, copy real `.env` files, load GitHub credentials, or connect to production to make local testing work.

- Connection refused: verify Docker is running and `local:setup` completed; do not reuse unrelated Postgres/Redis services.
- Port in use: choose unused ports with the variables above; never kill another agent's server.
- Login fails: rerun setup, then use email/password, not GitHub; setup restores the known local password.
- Signup says invite used: run `local:invite` and open its new link. Existing codes stay one-use.
- Signup says rate limited: wait for its Retry-After or use the seeded login. Do not bypass limits in application code.
- No sample source: rerun setup; it initializes local Ploy Git storage and repairs the fixture's provider metadata.
- No live deployment: expected for the UI/API-only workflow; MinIO is ready but builds require additional services.

## Stop and clean up

Stop the `local:dev` foreground job with Ctrl-C (or stop the exact task-owned background job). Then:

```bash
pnpm local:down
```

This removes **only this checkout's dedicated containers/network**, preserving database/MinIO volumes for reuse. `pnpm local:stop` merely stops them. Neither command deletes volumes or fixture source. Never stop or reset the shared Compose stack. If the user requests complete removal, obtain confirmation before deleting this task's volumes or `.local-test` fixture data. State deliberately retained local data in the handoff, and remove temporary worktrees after finishing with them.
