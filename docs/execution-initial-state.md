# Current Source INITIAL state witness

Status: **pure sibling codec/public fixtures only**, not a mounted endpoint, effect permit, current SQL proof or transport. `/internal/authority/v1/initial-state` fills a concrete Host integration gap: the frozen v2 initial-admission proof does not carry actual FIRST agent lineage, armed START commitment or canonical public repository/API expectations. The old v2 schema remains unchanged.

The read-only query is signed by the current enrolled `platform-request` role and the response by the current enrolled `backend-response` role, using the existing canonical JSON/Ed25519 primitives. No new key role, recipient encryption, config certificate or Root-trust endpoint is introduced.

- Queries have only provision/start intent, original registered selector, fresh nonce and original <=250ms window. START selects the original signed START commitment; PROVISION forbids it. No query-provided publicSource, API URL, agent, permission or expected authorization fields are accepted.
- Request hash is `executionCanonicalHash("execution-initial-state-query", FULL_SIGNED_QUERY)`; response echoes the entire exact query and nonce. It is bounded by that original query window, not receipt-time renewal.
- Response facts are Source-owned actual original selector/initialAgentHash, API URL/publicSource, current control revision/head plus the exact five reviewed resource facts, registered/starting/launched phase and actual durable START commitment. Existing reviewed lifecycle/config schemas are reused. An owned enrolled Source origin is required when verifying the returned API URL.
- Registered facts are unarmed/null; starting/launched facts require the exact query-selected original START commitment. Provision cannot consume a starting or launched record. No private config bytes, Vault secret, inference grant or allow/permission boolean is returned.

The **actual Source producer** must read immutable original task-create FIRST lineage, actual task/registration, approved canonical public repository binding, actual current operator/principal/model/resource rows, actual create funding and the persisted signed START operation. Database-time fences and final signing must remain within the original250ms body/read/SQL budget. Merely signing caller-supplied facts does not implement this producer.

For fresh provision/starting effects, actual held sandbox+turn/create funding and current accepted agent/policy/resources must be checked. A launched response is SAME original reserved boot+signed START reconciliation metadata only: the initial held turn may already have been released after a completed turn, and this cannot authorize another reserve/install/start. Host must already have the original durable START slot and actual RAM owner; no adoption from serialized facts. READ/STOP never call this live-eligibility witness and remain available through current control ownership after funding/execution expiry or revocation.

The250ms bound is a **read snapshot bound, not an SDK execution lease**. Host retains the original Source-signed provision/start window and allocation deadline, obtains fresh actual state before SDK effects and revalidates after awaits before further effects. Refreshing a snapshot cannot renew the original operation, replay a POST, make a Root owner or bypass actual image/no-agent/known-handle/nonce/lock gates.

Exported guarded functions: `verifyExecutionInitialStateRequest`, `verifyExecutionInitialStateResponse`, `signExecutionInitialStateRequest`, `signExecutionInitialStateResponse`, `executionInitialStateRequestHash`; strict request/response/facts schemas and inferred types. Expected frames contain independently owned current public trust/clock and, for responses, owned Source origin. Omit absent optional fields rather than insert `undefined`. No package export, client, route, schema migration or availability is shipped by this unit.

```sh
pnpm exec vitest run --no-file-parallelism packages/sandbox-core/src/execution-initial-state.spec.ts packages/sandbox-core/src/execution-initial-state-vectors.spec.ts
pnpm exec tsc --noEmit -p packages/sandbox-core/tsconfig.json
pnpm exec tsx --tsconfig packages/sandbox-core/tsconfig.json scripts/generate-execution-initial-state-vectors.mts
pnpm exec prettier --write packages/sandbox-core/src/execution-initial-state.vectors.json
```

All three golden states are independent PUBLIC SYNTHETIC data, not actual current Source database observations or effect sequences. No database/cache/provider/inference is used by these codec tests.
