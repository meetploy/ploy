# Selected-repository source and publication broker

This is a generic Ploy service-project capability, not a Phantom maintainer credential. It is disabled unless `REPOSITORY_BROKER_ENABLED=true` on the API **and** the individual broker is explicitly enabled. Publishing has a separate per-broker flag. Do not enable either capability in a rollout until an owner-selected private fixture has passed the checklist below.

Customers of a service project who have no Ploy account connect GitHub through a separate, per-project GitHub App: see `docs/repository-broker-customers.md`. Everything below about native clients and Ploy browser sessions is about Ploy users.

## Trust boundary

- A service organization owner/admin configures an explicit project/native-client mapping. The native registry client must belong to that organization; its revision and the configured API issuer are pinned. Configuration or service-key rotation increments the broker version, invalidating previous owner grants and fencing their tasks. Registry revision changes also deny new admissions until reconfiguration and fresh owner consent.
- The native app authenticates using the existing public-client PKCE flow. `nativeUserinfo(token, serverPinnedClientId)` supplies the canonical Ploy `sub`. Email, a requested tenant ID, an arbitrary issuer, GitHub usernames and claimed organization membership are not identity authority. Public native login grants no roles in the service owner's organization. Native requests and signed-browser selected-repository consent are registered before generic platform-session/organization middleware: a verified public user does not need membership in the service owner's organization to consent to their own installation repositories. Service-credential provisioning and rotation remain organization-owner/admin operations.
- Repository consent is separate from identity consent. Every new user starts with zero repository grants. The native token can request a browser consent page, but cannot select a repository or approve it by itself. Approval requires a signed Ploy browser session for that same canonical owner, a one-use ticket (five minutes by default, at most 30 minutes on request), exact same-origin POST, a selected repository and explicit confirmation.
- Eligible repositories must currently belong to that Ploy user **and** an active, unsuspended GitHub App installation owned by that user. This first implementation supports GitHub App repositories only. It never falls back to an owner's OAuth credential, operator `gh` login, platform session, or a desktop CLI credential for GitHub access. Installation replacement, repository identity/name changes and owner/grant/client version changes require a new connection/task. Approving a new grant for the same service/owner/tenant/repository transactionally revokes its older grants; a partial unique index prevents parallel active connections. Old leases are revoked or remain visibly pending, and existing tasks cannot silently adopt the replacement grant.
- A tenant ID is a consent-bound service context label, not proof of identity. The service must derive its tenant from its own verified native-principal mapping and match the exact issuer/subject in every binding. A grant binds broker/service project and organization, native client, canonical owner, tenant, exact repository, read/publish permission, version, expiry and revocation state. Task admission additionally pins the task UUID and original source SHA. A different grant, repository, tenant, owner, source or version cannot replace an existing task binding.

## Operator CLI

Use `ploy auth login` for the ordinary Ploy owner/admin login, then create the service project and a scoped native client through the existing CLI. Use its exact returned `org_<org>_<slug>` client ID; do not invent an audience.

Configure trusted service access with a randomly generated base64url service secret piped on **stdin**. Preserve the same secret directly in the trusted service's secret store; do not print it, put it in argv, commit it, or send it to a sandbox/desktop. The API stores only its SHA-256 digest. Configuration responses never contain the secret.

```sh
# Read metadata only.
ploy api repository-broker get --org ORG --project PROJECT

# Pipe a pre-generated 32+-byte random base64url secret from your secret manager.
# These flags are intentionally explicit; configuration/rotation fences old grants.
secret-manager-read-service-secret | ploy api repository-broker configure \
  --org ORG --project PROJECT --native-client CLIENT \
  --service-secret-stdin --enabled false --publish-enabled false --confirm PROJECT
```

Native owner-access commands deliberately use `--native-token-stdin`, **not** the CLI's platform login or an environment-token fallback. Use the owner's scoped native access token through a private pipe from the application's credential store; never export it into an agent environment.

```sh
native-token-private-pipe | ploy api repository-broker access request \
  --broker BROKER --tenant TENANT --permission read publish --ttl 86400 --native-token-stdin
# Open the returned consentUrl, sign in to Ploy as the same owner, select one repo,
# read the listed permissions, and explicitly approve. Request alone grants nothing.

native-token-private-pipe | ploy api repository-broker access status \
  --broker BROKER --consent-id CONSENT --native-token-stdin
native-token-private-pipe | ploy api repository-broker access list \
  --broker BROKER --tenant TENANT --native-token-stdin
native-token-private-pipe | ploy api repository-broker access revoke \
  --broker BROKER --grant GRANT --confirm GRANT --confirmation REVOKE --native-token-stdin
```

The CLI has no command that prints installation credentials. Native credentials and service secrets are accepted only over stdin. API errors, network exceptions and response values are scrubbed instead of echoing credentials.

## Exact HTTP contract

All endpoints are under the configured Ploy `API_URL` origin, use `Cache-Control: no-store`, and accept JSON except the signed-browser consent form. Do not use a caller-controlled `Host` or issuer to choose an introspection endpoint.

Project management, using the ordinary Ploy session and organization owner/admin authorization:

- `GET /orgs/{orgId}/projects/{projectId}/repository-broker`: credential-free metadata.
- `PUT` at the same path: `{nativeClientId, serviceSecret, enabled, publishEnabled, confirmation:"CONFIGURE"}`. The registered client must belong to the explicit service project organization. This is the only route that receives the root-service secret, and it does not return it.

Owner native bearer at `/repository-broker/{brokerId}`:

- `POST /consents`: `{tenantId,permissions:["read"]|["read","publish"],ttlSeconds:60..2592000,consentTtlSeconds?:60..1800}`. Returns `{consentId,consentUrl,expiresAt}`; `expiresAt` is the **request** (browser ticket) expiry, in Unix milliseconds: five minutes by default, or `consentTtlSeconds` when given. Callers that validate a short upper bound keep the default; a caller that expects the user may first install or extend the Ploy GitHub App can opt into up to 30 minutes. The requested consent duration is shown on the approval page.
- The consent page lists only eligible repositories. When none qualify it shows no form; both the empty state and a "Repository not listed?" section link to `https://github.com/apps/$GITHUB_APP_NAME/installations/new` (install, or configure an existing installation to add repositories; the installation webhook imports them for the installing user) and a reload link that keeps the same ticket, with the time the link stops working: the earlier of the ticket expiry and the requested consent's own expiry. Before the install link, both say that the app itself asks for more permissions than the service gets and that the user can choose "Only select repositories" on GitHub; the page does not list the app's permissions, because that list can change. After approval the page tells the user to return to their app; the request carries no return URL, so there is no redirect.
- `GET /consents/{consentId}`: `{status:"pending"|"active"|"revoked",selection?}`. Only the requesting canonical owner can read it.
- `GET /repositories?tenantId=...`: only that owner's active, explicitly selected grants, never every installation repository.
- `POST /grants/{grantId}/revoke`: `{confirmation:"REVOKE"}`. Future admissions are denied and existing upstream tokens are revoked or durably marked pending.

The consent URL is `/repository-broker/consent/{consentId}?ticket=...`. Its GET/POST use signed browser login, not a service/native bearer. POST selects exactly one `repositoryId` and requires `confirmation=ALLOW` plus the one-use ticket and same origin. Closing the page declines by doing nothing.

Trusted-service bearer at `/repository-broker/{brokerId}`:

- `POST /grants/list`: `{tenantId,identity:{issuer,subject}}` returns `RepositorySelection[]`.
- `POST /grants/authorize`: `{tenantId,identity,repositoryId,authorizationId,version}` returns one `RepositorySelection`.
- `POST /grants/refs`: the same binding plus `{kind:"branches"|"pulls",page:1..10}` (strict), or `{kind:"commit",sha}` with one full commit SHA, answered with `commit:{sha}` when it is a commit of the repository and `commit:null` otherwise (Phantom checks a pasted start commit with it before creating a task). Returns `{repositoryId,kind,page,nextPage,defaultBranch,refs?:[{name,sha}],pulls?:[{number,title,headRef,headSha,baseRef,draft,crossRepository}]}`: names and commit SHAs only, at most 100 branches or 50 open pull requests per page. The broker authorizes the binding exactly like `/grants/authorize` (owner subject, tenant, version, active grant, broker/client version), so an unknown, revoked or foreign grant fails like a missing one. It mints a selected-repository credential with `contents:read, metadata:read, pull_requests:read`, uses it for two GitHub reads (repository identity, then one list page) and revokes it before answering; the token never leaves the broker. Lookups are rate-limited to 30 per minute per broker and owner subject in Redis, counted before authorization so probes spend the same budget, and fail closed (503) when Redis is unavailable. No task, lease row or sandbox is involved.
- `POST /leases`: the previous binding plus `{taskId,revision,operation:"read"|"push"|"pr",ttlSeconds:5..120,command?}`. `revision` is the original pinned source, not a mutable working HEAD. Returns the exact input plus `{url,grantId,token,leaseExpiresAt,credentialExpiresAt}`. These routes accept the project-mapped service credential only; native login never becomes a service credential.
- `DELETE /leases/{grantId}`: `{revoked,pending,uncertain?,safeAfter?}`. A successful HTTP response is **not** evidence of revocation when `pending` is true.
- `POST /leases/revoke-command`: `{tenantId,identity,taskId,commandId}`. Inserts an idempotent cancellation tombstone even before issuance exists, preventing late issuance after a cleanup acknowledgement. Returns the same explicit revocation state.
- `POST /leases/revoke-task`: `{tenantId,identity,taskId}`. Fences the whole task, including source reads and future commands, and revokes all its known credentials.
- `POST /pull-requests`: the lease input with `operation:"pr"` and a typed PR command. The broker checks the repository's GitHub identity, exact branch head, base existence and original-source ancestry before creating the PR and revoking its credential. Returns `{pullRequest:{number,url},revocation}` and never returns the PR token.

`RepositorySelection` is `{repository:{id,url,label,visibility:"public"|"private",permissions:("read"|"publish")[]},binding:{tenantId,repositoryId,url,authorizationId,version,identity:{issuer,subject}}}`. Permissions come only from the approved owner grant; clients must deny publication when metadata is missing or read-only, never infer it from visibility. External repository IDs are always `github_<actualNumericGitHubId>` so public and owner-approved views of the same repository cannot become different resources. Ploy's internal repository-row ID stays private in the grant FK; the opaque `authorizationId` is separate. URLs are credential-free canonical `https://github.com/owner/repository.git` strings, never identity authority.

`POST /commands/status` with service bearer and `{tenantId,identity,taskId,commandId}` returns only credential-free ledger metadata: `{grantId,status,publicationStatus,publicationResult:{number,url,headSha,base}|null,leaseExpiresAt,credentialExpiresAt,credentialExpiryObserved}`. When `credentialExpiryObserved` is false, the timestamp is a conservative unknown-issuance bound, not an observed provider expiry. PR admission is a durable compare-and-swap; uncertain create outcomes are never blindly replayed. Before the write, the broker reloads the task binding, operation/lease state, owner grant, broker epoch, repository connection and native-client revision. A durable `creating` intent is committed before a dedicated single-connection dispatch transaction locks the client first and then the authority/task/operation rows through response recording. Task/command/lease/grant/configuration revocations contend on those same PostgreSQL rows, so a committed pre-dispatch cancellation cannot be crossed even if deleting the still-live upstream token fails. A revocation arriving after dispatch cannot acknowledge through the held fence; an unknown already-dispatched publication remains pending even after its credential has been revoked. Cancellation never claims to undo a GitHub request already dispatched. GitHub PR creation has no expected-head compare-and-swap: the broker checks before creation and validates the returned head/base afterwards, records a changed-head result for inspection, and does not automatically delete or close a PR. Trusted branch-writer isolation is necessary to prevent a transient wrong-head PR; a later external push can always move an ordinary GitHub PR.

A publish `command` is `{operation:"push"|"pr",commandId:UUID,expectedRevision:40hex,expectedContentHash:64hex,confirm:true,branch,base?,title?,body?,draft?}`. PRs require a distinct base and branch and a nonempty title; `draft` is only valid for a PR. Fields are typed data, never shell fragments. The service must check the command's expected content hash and exact revision against its quiesced checkout; Ploy cannot independently observe a remote service's filesystem.

## Real credential lifetime and recovery

GitHub App installation tokens normally expire after approximately **one hour**. `credentialExpiresAt` is GitHub's actual expiry. `leaseExpiresAt` is a dispatch/admission deadline of at most 120 seconds. **A lease does not shorten a raw GitHub token's lifetime.** Neither token type is branch-scoped. Permissions are narrowed to one selected GitHub repository and explicit minimum permissions:

- Read: `contents:read`, `metadata:read`.
- Push: `contents:write`, `metadata:read`.
- PR: `pull_requests:write`, `contents:read`, `metadata:read`.

Before the provider is called, Ploy durably creates a unique pending operation keyed by broker/task/command (or one stable source read per task). The App JWT used for issuance is cryptographically pinned to an absolute dispatch deadline at most 120 seconds after the pending record, so a paused worker cannot later sign a fresh mint request after cleanup's conservative provider bound. This deadline is distinct from the installation token's real one-hour lifetime. A repeated identical, still-live issued request returns the same encrypted-at-rest credential, not another token. A mismatched, expired, cancelled, pending or uncertain request never mints again. Lost provider acknowledgements remain uncertain and fenced. The issuance-plus-3900-second `safeAfter` value is only a conservative **advisory retry estimate**, never proof of expiry: GitHub could authenticate a request and delay creating its token. A tokenless unknown issuance therefore stays pending even after that estimate; it cannot be looked up or individually revoked through GitHub. Only observed actual expiry, affirmative upstream revocation, or another authoritative provider invalidation can complete cleanup. Failures proven to occur before any provider request (missing configuration or expired/signing admission) are recorded as not issued instead of claiming unknown tokens exist.

Every delivered token must be revoked through upstream `DELETE /installation/token` in the trusted caller's `finally`. If a service loses the issuance response and does not know the grant ID, it must call `revoke-command` or `revoke-task`, not issue again. A durable API cleanup worker runs at startup and every ten seconds; failed revocations remain in the encrypted ledger for retry, including after a restart. Batch retry times avoid starving later expired leases. Grant revocation/configuration rotation also schedules known credentials for cleanup. Cleanup remains available when source/publish flags or the native registry connection are disabled.

`pending:true` means the credential may still work. Do not resume writers or expose a checkout to an agent while cleanup is pending. If the token is unknown after a provider response loss, remain blocked until cleanup affirmatively confirms safety; elapsed advisory time alone never permits writer resumption, and recovery may require explicit owner/operator intervention. Outages and API downtime can delay revocation; no exact two-minute credential guarantee is claimed.

## Trusted Git transport and publication

The consuming service must keep service and installation credentials out of desktop state, prompts, agent UID environments, files, argv and logs. Quiesce untrusted writers first. For publication, export the agent-owned repository as an uncredentialed bundle under its untrusted UID, then import it into a **new root-private bare repository** with no inherited config, hooks, filters, alternates or credential helpers. Use the selected-repository token only for one trusted HTTPS Git subprocess. Push only the explicitly confirmed task branch, never force-push, and verify expected revision/content and source ancestry. Revoke before resuming the untrusted UID. Provider tokens cannot enforce a branch restriction; the trusted service must. As defense in depth the broker refuses to mint a push/PR credential whose typed command declares the repository's (synced) default branch; this is not a substitute for the service's own branch policy (Phantom only publishes its generated `phantom/task-<id>` branch).

## Verification and rollout gate

Deterministic tests cover principal/audience/tenant/repository/version isolation, explicit consent and CSRF/XSS boundaries, minimum provider permissions, honest expiry, CLI stdin/redaction, pending-before-mint ordering, idempotency, cancellation tombstones, provider-ack uncertainty, upstream revocation failure and changed-source fences.

Before enabling a real project, prove with an owner-created disposable private fixture and explicit repository consent:

1. A second/public native user has no repository selections or service organization roles before consent.
2. The owner selects just the fixture for read; source fetch checks its exact repository ID and pinned SHA. A different repository/owner/task/version fails.
3. Read-only consent cannot mint write credentials. Explicit publishing consent can push only a confirmed task branch through the trusted clean-root transport. Prove malicious checkout hooks/config cannot read credentials.
4. PR creation checks the expected remote head and source lineage. Mutated head/confirmation/content is rejected, and no force push occurs.
5. Revoke upstream on success/failure. Simulate lost issue ACKs and cleanup failures; late requests do not remint and writers remain blocked while pending. Restart the broker and prove durable cleanup.
6. Rotate/revoke the native connection and owner grant, then prove old tasks cannot reuse it.

No real private-fixture proof or production enablement is implied by passing deterministic tests. This broker followup depends on the coordinated cloud/native-auth foundation schema. Its generated additive three-table migration is `packages/db/migrations/20261031180716_repository_broker/`, generated after main `06b4151` and parented by `20261031164526_sandbox_creation_attempts` after `20261031141528_cloud_foundations`; prior snapshots are unchanged. Validate/apply in a dedicated schema-aligned local `ploytest_*` database, never by resetting shared development data or applying uncoordinated legacy checkout migrations.
