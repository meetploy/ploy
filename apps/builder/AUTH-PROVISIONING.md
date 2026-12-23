# Production auth provisioning

## Deployment policy

- Ploy Auth is production-only until isolated preview auth exists. A preview declaring `auth` fails before binding/schema writes. Auth-less previews do not synchronize project database/auth bindings or initialize schemas. The deployment resolver also withholds production auth and every database alias targeting its database from previews.
- New auth databases are named `auth-<projectId>-<bindingName lowercase>` within the organization, not just `auth_db`. Existing project auth/database binding IDs are retained, including legacy shared databases; this change does not migrate existing user data or split an already-shared database. The auth binding owns database selection even if the same binding is listed in `db`.
- Direct builder execution requires `DB_URL` and successfully initializes the idempotent auth schema before publishing either binding. Every production redeploy retries setup, including an existing binding and deployments without a config.
- Isolated migrator execution inserts a new auth binding with `schemaReady: false` before its database binding. Runtime resolution withholds pending auth and its database aliases, including from an older production deployment. The migrator changes readiness to true only after schema initialization succeeds. Failures propagate and leave pending bindings unavailable; the next production deployment retries initialization. Compatible reinitialization never resets an already-ready binding.

## Initial settings

```yaml
auth:
  binding: AUTH_DB
  allow_signups: false
  require_email_verification: true
```

Both settings must be booleans. `verification_link_sign_in` is `any_browser` (default) or `same_browser` and is seeded the same way. Signup is closed for a **new** production auth binding unless `allow_signups: true` is explicitly configured. Email verification defaults to true; set `require_email_verification: false` to opt out for a new binding, or change **Auth > Settings > Require email verification** for an existing one. Existing stored values, including false, are unchanged. These are insert-only seed values: subsequent deployments preserve dashboard settings and JWT secrets, even when configuration changes or the binding is renamed. Existing signup settings are not silently changed.

## First-provisioning 404 diagnosis

No production database reads were used. Inspection of `packages/db/src/storage.ts` shows that placement creation waits for the Turso control-plane create request and records a namespace, but does not test its SQL data plane. `apps/db/src/serve.ts` resolves that placement and wraps libSQL errors in its own HTTP 500 JSON envelope. A local HTTP server returning namespace-not-found 404 reproduced the installed libSQL client's exact error: `SERVER_ERROR: Server returned HTTP status 404: Namespace not found` (with an additional cause in the error chain).

Auth setup now sends a read-only `SELECT 1` readiness probe. Only that demonstrated namespace-not-found libSQL error, wrapped in the DB service's HTTP 500 failure envelope, is retried: at most eight attempts, each with a five-second request timeout, and 250 ms exponential backoff capped at two seconds (under 50 seconds total excluding scheduler delays). Bare DB-service route 404s, unspecified libSQL 404s, control-plane 404s, authentication, network, timeout, and SQL errors fail immediately. Auth DDL and arbitrary/customer SQL are **never retried** automatically. A failed idempotent DDL attempt is retried only by the next deployment; initialization errors are not swallowed.

This establishes and covers the namespace propagation failure path locally; it does not assert that every reported production 404 has that cause.

## Rollout and local verification

Apply `20261029093938_project_auth_schema_ready` before deploying consumers of `schemaReady`. Its default true keeps existing bindings usable; new isolated-migrator bindings explicitly override it to false. Deploy the resolver readiness/preview guard with the builder and migrator changes before enabling new auth onboarding.

Use an explicitly configured isolated local Postgres for auth/migrator integration tests, plus in-memory SQLite for interrupted/idempotent DDL coverage. Do not run these tests against production. Scoped tests include `auth-*.spec.ts`, `migrator.spec.ts`, and `packages/tools/src/ploy-auth-config.spec.ts`; resolver coverage lives in its own package.
