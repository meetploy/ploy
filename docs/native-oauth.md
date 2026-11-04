# Native public-client OAuth

Native OAuth is additive. Existing `/oauth/authorize`, `/oauth/token` and
`/oauth/userinfo` retain their CLI/confidential-client contract. Native tokens
are **not Ploy sessions** and cannot authenticate the platform API. The legacy
code exchange now consumes its code atomically with session creation.

## Opt-in registration

No native client is enabled by default. Register organization-owned applications
through the authenticated API/CLI described below, without changing server
configuration. Existing operator-managed `NATIVE_OAUTH_CLIENTS` registrations
remain supported and take precedence; their trusted first-party browser flow
is unchanged. Do not change production configuration as part of adopting this
code:

```sh
NATIVE_OAUTH_CLIENTS='[{"clientId":"suneiro-desktop","redirectUris":["http://127.0.0.1/callback"],"scopes":["openid","profile","email","phantom"]}]'
```

Registrations have exactly `clientId`, `redirectUris` and `scopes`. Client IDs
must be unique. Scopes are registered app-defined OAuth scope tokens (1–128
printable ASCII characters, excluding spaces, double quotes and backslashes);
`openid` is mandatory. `profile`/`email` control optional identity claims; other
scopes are opaque to Ploy auth. `phantom` above is an example app scope, not a
platform permission. Invalid registrations fail closed. Removing a client or
one of its granted scopes denies existing credentials on their next use.
Registration removal is not durable grant revocation: restoring the same
registration can re-enable unexpired, unrevoked credentials. Use `/revoke` to
invalidate a grant permanently.

Loopback registrations omit the port. Actual authorization requests must use
`http://127.0.0.1:{port}/callback` with a decimal port from 1 to 65535 and the
exact registered path. No `localhost`, other IP forms, credentials, fragments,
query strings, path normalization, or zero-padded ports. HTTPS redirect URIs
are also supported, but must match a registration byte-for-byte. HTTP is only
allowed for numeric IPv4 loopback. Custom schemes and wildcard redirects are
not supported.

## Persistent organization registry and CLI

Authenticate the CLI with an existing Ploy login, then manage clients only in
organizations where you are an owner/admin. Members, viewers and non-members
cannot list, read or mutate registrations.

```sh
ploy api native-oauth client create --org <orgId> --name suneiro-desktop \
  --redirect-uri http://127.0.0.1/callback --scope openid profile email phantom --json
ploy api native-oauth client list --org <orgId> --json
ploy api native-oauth client get <clientId> --org <orgId> --json
ploy api native-oauth client update <clientId> --org <orgId> \
  --confirm <clientId> --public-login true --json
ploy api native-oauth client revoke <clientId> --org <orgId> --confirm <clientId>
ploy api native-oauth client delete <clientId> --org <orgId> \
  --confirm <clientId> --confirmation DELETE
```

Creation returns the immutable, globally unique audience
`org_<orgId>_<name>`. The slug is lowercase alphanumeric/hyphen, at most 64
characters. A caller cannot choose another organization's audience, claim an
operator/env ID, rename an audience, or reuse a retired ID. The exact returned
`clientId` must be configured in the native app and the relying service's
issuer/client allowlist; it is not necessarily `suneiro-desktop`. These
commands do not alter local app settings, global credentials or deployments.

API (all owner/admin-authorized):

- `GET /orgs/{orgId}/oauth/native/clients` → `{clients:[...]}`.
- `POST /orgs/{orgId}/oauth/native/clients` with
  `{name,redirectUris,scopes}` → HTTP201 `{client:{clientId,...}}`.
- `GET /orgs/{orgId}/oauth/native/clients/{clientId}` → `{client:{...}}`.
- `PATCH /orgs/{orgId}/oauth/native/clients/{clientId}` with
  `{confirm:<clientId>,redirectUris?,scopes?,allowPublicLogin?}` → `{client:{...}}`.
- `POST /orgs/{orgId}/oauth/native/clients/{clientId}/revoke` with
  `{confirm:<clientId>}` revokes every outstanding grant/code/consent but keeps
  the client available for future sign-in.
- `DELETE /orgs/{orgId}/oauth/native/clients/{clientId}` requires
  `{confirm:<clientId>,confirmation:"DELETE"}` and permanently retires the ID.

Policy updates, revocation and deletion advance a durable registration
revision. All prior consent tickets, codes, access and refresh credentials
are invalidated, including concurrent issuance against an old revision.
Restoring earlier policy cannot revive old registry credentials. This is
stronger than the backwards-compatible env registration behavior described
above. Redirects/scopes are replaced as complete arrays; owner/client ID are
immutable. CLI update uses `--redirect-uri`, `--scope`, `--public-login true|false`.

### Explicit browser consent and public onboarding

Registry clients are private by default: only members of the owning
organization may authorize them. An owner/admin must explicitly enable
`allowPublicLogin` for an external-user application such as Suneiro. Then new
Ploy users may sign up/sign in through the normal browser login and authorize
the application, without joining its operator's organization.

**Every registry authorization requires explicit browser consent**, even for
organization members. The page displays the application slug, owning
organization name/ID, exact client ID, requested identity/application scopes,
and callback address as escaped text. Approval only releases scoped identity:
it does not create organization membership, platform permissions, or Phantom
tenant access. The relying application separately authorizes its own resources.

The browser submits `POST /oauth/native/authorize` with form fields
`consent=<opaque-ticket>&action=approve|deny`. Native apps do not implement
this step: the opened browser does. Tickets have 256-bit entropy, are stored
hashed, expire after 120 seconds, and bind the authenticated user, client,
policy revision, redirect, state, scope and S256 challenge. Approval requires
an authenticated browser cookie plus an exact trusted API `Origin`; a
cross-site POST is rejected. One-use consumption and code creation share one
transaction, and policy locking prevents approving a different revision than
the one displayed. Denial returns the original state and `error=access_denied`
without a code. Pages forbid framing/scripts via CSP and are not cached.
Expired/stale tickets require starting browser sign-in again.

## Endpoints

All paths are relative to the trusted Ploy API origin. Configure `API_URL` and
`UI_URL` for browser login callbacks; the incoming Host header does not choose
the callback origin. Responses use `Cache-Control: no-store`, `Pragma:
no-cache`, and `Referrer-Policy: no-referrer`. No native endpoint sets a session
cookie. Invalid client/redirect requests fail locally, never redirect to an
untrusted target.

### `GET /oauth/native/authorize`

Required query parameters:

| Parameter               | Value                                                         |
| ----------------------- | ------------------------------------------------------------- |
| `response_type`         | `code`                                                        |
| `client_id`             | Registered public client, e.g. `suneiro-desktop`              |
| `redirect_uri`          | Registered HTTPS URI or exact loopback path with runtime port |
| `state`                 | Client-generated unpredictable value, 16–512 characters       |
| `code_challenge`        | Unpadded base64url SHA-256 of verifier, 43 characters         |
| `code_challenge_method` | `S256` only                                                   |
| `scope`                 | Space-separated subset of registration, including `openid`    |

The desktop client binds its loopback listener before opening the browser,
generates fresh state and a 43–128-character RFC 7636 verifier, and retains the
verifier locally. Ploy's existing browser sign-in is used when necessary; all
validated authorization parameters survive that round trip. For operator/env registrations, a logged-in
browser receives a 302 to the exact callback with `code` and the original
`state`. Registry applications first show the explicit consent page described
above; only approval issues that callback code. The desktop must compare state before exchanging the code. There is
no client secret and no implicit/device/password grant.

### `POST /oauth/native/token`

Content type: `application/x-www-form-urlencoded` (not JSON).

Authorization-code form:

```text
grant_type=authorization_code
client_id=suneiro-desktop
code=<callback-code>
redirect_uri=http://127.0.0.1:49152/callback
code_verifier=<original-verifier>
```

The redirect must equal the original request, including its dynamic port.
Code, client, redirect, verifier and expiry are checked together. A code can
issue only one grant, even under concurrent exchanges. Invalid bindings do not
consume a valid code. Consumption and token creation share one transaction.

Refresh form:

```text
grant_type=refresh_token
client_id=suneiro-desktop
refresh_token=<latest-refresh-token>
```

Success JSON:

```json
{
  "access_token": "<opaque-access-token>",
  "token_type": "Bearer",
  "expires_in": 600,
  "refresh_token": "<opaque-refresh-token>",
  "scope": "openid profile email phantom"
}
```

Scopes cannot be expanded during refresh. Refresh rotates both tokens and
invalidates the prior access token. Reuse of an old refresh token revokes the
entire grant, including the winner of a concurrent refresh race. Clients must
serialize refresh and **must not retry a refresh after an ambiguous network
failure**: reconnect through browser sign-in instead. Rotation is not an
idempotent exchange.

### `POST /oauth/native/revoke`

Form fields: `client_id`, `token` (access or refresh); optional
`token_type_hint=access_token|refresh_token`. Returns empty HTTP 200 for known
and unknown tokens. Revokes the entire grant, including if the submitted token
was already rotated. Tokens belonging to another client are not revoked.
Revocation and rotation use the same grant row lock.

### `GET /oauth/native/userinfo`

Send `Authorization: Bearer <native-access-token>`. Success:

```json
{
  "sub": "<stable-ploy-user-id>",
  "aud": "suneiro-desktop",
  "client_id": "suneiro-desktop",
  "scope": "openid profile email phantom",
  "name": "Example User",
  "picture": null,
  "email": "example@example.test",
  "email_verified": true
}
```

`name`/`picture` require `profile`; `email`/`email_verified` require `email`.
`sub`, `aud`, `client_id` and `scope` are always present. Neither broad Ploy
sessions, refresh tokens, nor codes are accepted. Invalid/expired/revoked
access tokens return HTTP 401 with `WWW-Authenticate: Bearer
error="invalid_token"`.

A consuming app such as Phantom must call this endpoint at its configured
trusted issuer and validate **both** `aud` and `client_id` against its pinned
client allowlist, plus require `phantom` in the space-separated scope. It
must not accept caller-selected issuers, trust unvalidated profile claims, or
reuse Ploy platform-session validation. `phantom` does not grant platform API
access or select a tenant: Phantom independently maps the verified subject to
its tenant membership/authorization. This is an identity exchange, not a full
OpenID Connect provider: there is no ID token, discovery or JWKS endpoint.

## Persistence and expiry

- Code lifetime: 120 seconds; access lifetime: at most 600 seconds.
- Refresh grant absolute lifetime: 30 days from code exchange; rotation never
  extends it. Access expiry is capped by remaining grant lifetime.
- Code/access/refresh secrets have 256 bits of entropy and are stored only as
  SHA-256 hashes in dedicated native tables. Nothing is inserted into the
  platform `session` table. Treat opaque tokens as secrets regardless of prefix.
- Retain rotated credential hashes until their grant expires so reuse and
  revocation of older credentials remain detectable. Expired grants and their
  credentials, and expired codes, can be removed by a separately scheduled
  maintenance process; no automatic cleanup job is introduced here.
- Generated migrations add the native credential tables, persistent registry,
  short-lived consent records, and nullable revision bindings for legacy env
  compatibility. Apply the reviewed deployment migration graph through the
  normal migration workflow, not a reset/setup command.

## Verification

With local PostgreSQL/Redis running and workspace dependencies built:

```sh
DATABASE_URL=postgres://postgres:pw@localhost:5433/ploytest pnpm exec vitest run \
  apps/api/src/services/native-oauth-policy.spec.ts \
  apps/api/src/services/native-oauth.spec.ts \
  apps/api/src/routes/oauth-native.spec.ts \
  apps/api/src/routes/oauth-native-boundary.spec.ts \
  apps/api/src/routes/oauth-native-registry.spec.ts \
  packages/cli/src/commands/api/native-oauth.spec.ts --no-file-parallelism
pnpm exec turbo run build --filter=api
pnpm migrations:check
```

The integration fixture refuses non-local/non-`ploytest` databases, discovers
reviewed generated native migration paths rather than pinning a timestamp,
and applies only missing native schema additions. It refuses an incompatible
existing native schema rather than resetting it. Cleanup deletes only its
own test users/organizations, cascading their credentials and registrations.
Coverage includes S256 vectors, redirect confusion, disabled registrations,
code replay/concurrent consumption, refresh reuse/races, refresh/revoke races,
absolute expiry, scope/claim filtering, real platform/Better Auth negative
boundaries, and legacy CLI compatibility/concurrent code consumption.
