# Native clients and unattended execution foundations

Generic Ploy capabilities for authenticated desktop clients and unattended services. Resource setup uses the reviewed CLI/API; source configuration contains no credentials and does not replace global sandbox defaults.

## Contracts

- [Native identity](native-oauth.md): S256 PKCE, exact registered redirects, app-audience opaque access tokens, rotating refresh credentials and grant revocation. Owner/admin-managed persistent clients have immutable namespaced IDs and explicit, one-use browser consent. Public identity login is opt-in; it grants no organization membership, platform session or repository permission. Legacy CLI login remains compatible with atomic code consumption.
- [Owner-selected repository broker](repository-broker.md): project/admin-provisioned service access and separate canonical-native-owner selected-repository read/publish consent. Public users need no role in the operator organization. Repository identity is `github_<numericId>`; scoped GitHub App credentials are restricted to the selected repository and trusted service transport, never owner-OAuth/maintainer fallbacks. Dispatch leases do not shorten upstream token lifetimes. Unknown provider acknowledgements stay fenced until affirmative cleanup, not an advisory clock estimate. Source and publishing flags remain disabled until an owner-consented private fixture is proven.
- [Delegated AI](../apps/docs/content/ai/delegation.mdx): trusted services use `env.AI.delegate`/`revoke`; operators use `ploy api ai`. Signed task grants pin project/deployment, tenant, task, exact requested models, expiry and optional request/rate limits. Durable revocation and admission counters are platform-owned. Cached worker identities refresh before project credentials expire. Delegated requests reject top-level routing/fallback selectors; nested tool schemas are not restricted. Authorized aliases remain aliases, so use explicit cheap model IDs for constrained inference.
- [Process starts](../apps/docs/content/sandboxes/index.mdx): `startProcess(command, { processId, cwd?, env? })` ensures at-most-once launch for a caller-persisted id. Conflicting specifications return 409; uncertain preparation or delivery returns 503. `unknown` is not permission to replay. Claims survive control-plane restart and retained working storage, not volume loss or intentional mutation by code in that sandbox.
- [Workflow safety](workflow-runtime.md): the canonical durable engine preserves persisted sleep deadlines and suspension/replay semantics. A successful callback is never repeated because its completion acknowledgement was lost. Identical terminal acknowledgements have bounded retries; uncertainty is held for reconciliation instead of recording a false failure. `retries: false` disables automatic callback retries. HTTP/application failures retain bounded diagnostic causes without outbound bodies or headers.
- [Approved runtimes](sandbox-project-policies.md): project/org-bound Docker digest policies use fixed capability profiles. [Native provider recipes](boat-native-recipes.md) instead bind approved setup/artifact hashes, software manifests and actual immutable snapshot identity; they are not OCI imports. Activation selects software, not verified hardening or application task admission. Managed native canaries explicitly select a small machine and at most 600 seconds per create/resume; this is not an absolute all-resume credential lease.
- [Operator operations](sandbox-operations.md): owner/admin-only project sandbox lifecycle, exec, private stdin file writes, stable detached processes, read-only process inspection and bounded logs. Server-derived scope cannot be overridden. Confirmation binds destructive operations to the exact project and sandbox. Cleanup bypasses recipe/repository approval and never recreates a destroyed resource as a verification step.
- `POST /ai/v1/responses`: JSON/SSE forwarding with terminal Responses usage normalization. Stateless only: forced `store: false`; no stored conversation/previous-response references, background execution, retrieval/deletion, stored file/item references or hosted tools. Client-executed function/custom tools are supported.

## Important implementation entry points

- Repository broker: `apps/api/src/{routes,services}/repository-broker*.ts`, `packages/source/src/repository-broker.ts`, `packages/cli/src/commands/api/repository-broker.ts`. Its generated three-table followup migration is `20261031162224_repository_broker`, parented by the cloud foundation graph; provider-token columns use the existing encrypted secret storage type.
- Native routes/services: `apps/api/src/routes/oauth{,-native,-native-clients}.ts`, `apps/api/src/services/native-oauth{,-policy,-registry,-consent}.ts`.
- AI management/runtime: `apps/api/src/{routes,services}/ai-management.ts`, `packages/shared/src/ai-delegation-client.ts`, `packages/tools/src/ai-{delegation,gateway,usage}.ts`, `apps/handler/src/serve.ts`.
- Runtime policy/recipe/operator routes: `apps/api/src/routes/sandbox-{policy,recipes,operations}.ts`, `apps/sandbox/src/{project-policy,boat-project-policy,boat-recipe,boat-recipe-routes}.ts`.
- Process/lifecycle reliability: `packages/sandbox-core/src/{manager,process-start,launch-error,routes}.ts`, `apps/sandbox/src/manager.ts`, `packages/db/test/sandbox-lifecycle.spec.ts`.
- Canonical workflow engine: `packages/shared/src/workflow-step-runtime.ts`, its synchronized Next.js source copy, `packages/shared/src/workflow-runtime.ts`, `apps/handler/src/workflow-runtime-code.ts`, broker polling and emulator workflow service.
- CLI: `packages/cli/src/commands/api/{ai,native-oauth,sandbox,sandbox-policy,sandbox-recipe,project}.ts`, `packages/cli/src/commands/auth/whoami.ts`. Private values use stdin; identity output contains only verified issuer and subject. Environment lists/getters are redacted unless explicitly revealed.
- Public interfaces: `packages/types/src/{ai,sandbox,workflow}.ts`, shared binding types and Start/Next.js adapters.
- Additive database graph: `packages/db/migrations/20261031141528_cloud_foundations/`. Eight new empty tables and one nullable `sandbox.launch_policy_key` column; no unrelated organization-limit/DNS migration branches, data resets or history-table indexes.

## Launch recovery

A provider can create a VM successfully and then fail while uploading private initialization files. The manager persists the owned provider handle and policy generation as `provisioning` **before** that upload. Provider liveness alone is not readiness: a retry reinitializes the same known unit and marks it `running` only after configuration succeeds.

The PostgreSQL store uses a session advisory lock and autocommit on one checked-out connection. Wrapping external allocation and initialization in one SQL transaction would roll back the receipt on an upload failure and cause duplicate/orphan compute. Isolated PostgreSQL tests use a one-connection pool and temporary tables to exercise this exact failure and avoid hidden second-connection deadlocks.

Receipt-write failure cleans up only confirmed-new compute when a healthy locked read proves it was not adopted. It never destroys a retained volume or stops a known retained handle. Unknown ownership requires explicit reconciliation. Diagnostics correlate request, project, record, provider handle and initialization phase without environment values or provider response bodies.

## Verification

Build dependencies before integration tests; stale workspace `dist` artifacts can otherwise hide new schema/runtime exports. API changes require API/OpenAPI and CLI/UI client generation. Run focused tests with a dedicated, schema-aligned local PostgreSQL database (for example `ploytest_cloud_foundations`), never a reset of shared development or production data. Native fixtures reject remote hosts, non-test database names and connection-option query overrides.

Regression suites cover native token/consent replay and races, actual platform-auth boundaries, atomic AI quotas, generated workflow runtimes, process claim faults, real PostgreSQL launch receipts, scoped operator actions and stdin secrecy. The broker's isolated PostgreSQL suite additionally verifies a real scoped-native public nonmember, foreign-repository denial, atomic one-use approval, encrypted credential persistence, idempotent issuance, in-flight cancellation, uncertain-token recovery and original-source/replacement-grant fencing. Provider, image hardening, model compatibility and billed inference require separate live proofs; unit-test success is not deployment evidence.

## Deliberate limits

- No exactly-once arbitrary external side effects or process survival after host/volume loss. Uncertain workflow acknowledgements and launches require reconciliation.
- No stateful Responses resource ownership implementation or blanket coding-agent/provider conformance claim.
- AI request limits do not guarantee an exact dollar cap or cancel requests already admitted before revocation.
- Native auth is not an OpenID Connect discovery/ID-token provider or automatic application-tenant authorization.
- Native provider recipe approval is not a Docker import, read-only credential-profile proof, absolute execution lease or task-admission flag. Those require their own enforced primitives and actual hosted verification.
