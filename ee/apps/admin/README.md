# Ploy Admin

Instance-wide admin dashboard (Next.js App Router). Runs on port `3006` in
development and talks to the API's `/admin/*` endpoints.

## Access

Admins are configured out of band so admin rights cannot be granted through the
product itself. Set `ADMIN_USER_IDS` on the **API** to a comma-separated list of
user IDs (case-sensitive):

```
ADMIN_USER_IDS=<trusted-user-id>,<another-trusted-user-id>
```

Use IDs from trusted account records, after independently confirming their owners.
The legacy `ADMIN_EMAILS` setting is ignored; there is no automatic email-to-ID
conversion. An empty list denies all instance-admin access.

The email uniqueness migration rejects existing accounts whose addresses differ
only by case or surrounding spaces. Resolve such collisions after verifying
ownership before applying the migration; do not automatically merge accounts.

Every `/admin/*` endpoint checks that list server-side; the dashboard only
mirrors the check so non-admins get redirected instead of an empty shell.

## Pages

- **Overview** — instance counters (organizations, users, projects, deployments)
  and a warning when a background process is disabled.
- **Organizations** — read-only, searchable and sortable list of every
  organization. The detail page shows the organization configuration, its
  members, and the full build/deploy configuration of each project.
- **Processes** — kill switches for the background jobs and queue processors the
  worker runs. Toggles are stored in the `worker:process-toggles` Redis hash and
  picked up by the worker within ~5 seconds, on its next loop iteration.

## Development

```bash
pnpm dev            # from the repo root, starts the admin app on :3006
```

`ADMIN_URL` (default `http://localhost:3006`) must be set on the API so the
dashboard origin is allowed by CORS and trusted by better-auth.

## Deployment

The app ships as its own image, `ghcr.io/meetploy/ploy-admin`, built from the
`admin` target of `infra/split.dockerfile` and published by the `images`
workflow. It is also part of the unified image (supervisord program `admin`,
port 3006) and of the split/unified compose files as the `admin` service.

Build it locally with:

```bash
docker buildx build -f infra/split.dockerfile --target admin -t ploy-admin:test .
```
