# Private control plan READ codec

Status: **local, unexported and unmounted**. No plan producer, authenticated claim receiver, Root channel or effect permit is supplied here. The frozen v2 design remains `85f93b39e40a116c6dfc2510179d1122cfca6114aa7b1c295f72836f0212ab5a`; runtime/native/hosted/public capabilities stay false.

`packages/sandbox-core/src/execution-control-plan.ts` implements the jointly reviewed Source/Ploy request and reply codec (1078–1098). Its strict disjoint classes are `platform-control-plan-request` and `backend-control-plan-response`, action `read-control-plan`, purpose `execution-recovery`, audience `backend-execution:<deployment>:v2`. Existing `platform-request` and `backend-response` roles are used without widening any existing proof, registration, ReadAssertion or ExecutionAssertion union. Current public trust must be resolved independently; no caller-supplied key is authority.

Requests bind the full current-authorization subject, **actual workspace `contentHash` separately from `parentContentHash`**, idempotency key and frozen Root semantic hash. `resolve` requires `expectedPlan:null`; `check` requires the exact `{operationId,planRevision,planHash}`. Nonces and Ed25519 signatures are canonical base64url. Lifetime is at most 250ms, clipped to the original execution deadline. Replies bind the full signed request, exact Source operation/revision, strict business body, stable plan hash, workspace content hash and `current:true,state:prepared`; their lifetime cannot exceed the request.

Three distinct hashes are deliberate:

- Request envelope: `executionCanonicalHash("execution-control-plan-request", fullUnsignedRequestWithoutRequestHash)`; includes nonce, times, resolve/check reference and entire subject.
- Root semantic hash: unchanged **flat** JCS `{domain:"ploy-execution:execution-control-request:v2",authorityClass:"execution",action,businessBody}`. No plan/revision/transport fields are added to this frozen business DTO.
- Stable plan: `executionCanonicalHash("execution-control-plan", {operationId,planRevision,subject,contentHash,executionAction,idempotencyKey,controlRequestHash,businessBody})`. Excludes READ nonce/time/signature/state, but includes the EXACT full subject and controller-ready evidence bytes. A fresh READ changes transport bytes, not the plan. Controller provenance drift must deny the old plan, never silently rehash or revise it in READ.

Source must independently resolve an actual durable prepared operation and verified private payload references, recompute the expected strict business body and Root semantic hash, then recheck current operation/control/funding fences after asynchronous payload reads. Missing, expired, unknown or revoked records deny without writes, admission, provider activity or cache-miss creation. A signed caller body or an ACP outbox is not an operation producer. This codec validates signatures and metadata consistency, **not** actual current eligibility or storage provenance.

At every Root use, a fresh `check` must bind the Root nonce, exact stable plan reference and same subject within the **same original 250ms wall/monotonic budget** as current resource authorization. Original persisted claim expiry additionally clips the permit; neither transport refresh nor a new resource proof renews it. No cached claim-time plan fallback is allowed. These use-site integrations are not implemented by this codec.

## Deterministic verification

The Ploy fixture uses public synthetic seeds `0x42` (backend) and `0x43` (platform). The independent Source fixture uses its own public synthetic keys. Both five-action golden sets are retained, including complete request/reply canonical JCS strings, signatures and public trust. They are not enrolled keys, real receipts, valid encrypted archives or execution grants.

Generate Ploy vectors with `pnpm exec tsx --tsconfig packages/sandbox-core/tsconfig.json scripts/generate-execution-control-plan-vectors.mts`. Tests verify both producers independently through the Ploy codec, including all three hashes. The Source vector file is imported from the isolated Source producer and formatted locally; its signed objects and canonical JCS strings remain unchanged. Do not regenerate it using Ploy code.

Run `pnpm test:unit packages/sandbox-core/src/execution-control-plan.spec.ts packages/sandbox-core/src/execution-control-plan-vectors.spec.ts`. Coverage includes all five actions, fresh resolve/check stability, exact controller provenance drift, strict classes/fields, nonce/signature canonicalization, deadline boundaries, body/action mismatches, workspace/parent hash separation, current key revocation, duplicate/cross-role keys, duplicate JSON keys and signature/hash tampering. These tests perform no hosted operations.
