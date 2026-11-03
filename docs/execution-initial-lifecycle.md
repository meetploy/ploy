# Private initial lifecycle wire codec

Status: **private typed codec and public synthetic vectors; unmounted**. No HTTP client, host owner, provider operation, source claim, replay journal, runtime installation, approval or availability is created by this module. The parked encrypted config work is separate and unused. Existing canonical JSON and enrolled Ed25519 signature primitives are reused; there is no new carrier encryption or config certificate.

`packages/sandbox-core/src/execution-initial-lifecycle.ts` implements the reviewed `describe`, `provision`, `start`, `read`, `stop` family. The fixed proposed namespace is `/execution-backends/initial`; this document does not mount it.

## Data and authentication

- Current enrolled `backend-response` signs exact canonical request fields excluding only `signature`; request hash is `executionCanonicalHash("execution-initial-lifecycle-request", FULL_SIGNED_REQUEST)`, including signature. No self-referential requestHash field is accepted.
- Current enrolled `platform-request` signs strict response fields. The response echoes fresh request hash, nonce, action and project binding, separately from the original signed START commitment. Existing controller-ready evidence is independently authenticated with the current `controller-evidence` role. Packet-supplied public keys or trust are not accepted as an expected frame.
- `provision` contains the full validated immutable v2 admission descriptor. Its original registered subject, full descriptor hash and original FIRST startId are recomputed and compared; a subject/hash cannot reconstruct an omitted descriptor. Its response start commitment is null-only.
- START carries a signed config digest and exact byte length; private canonical UTF8 config stays in a separate bounded carrier string. Config is <=64KiB and total wrapper <=128KiB. The public synthetic goldens intentionally contain a clearly marked synthetic token, never a credential. Actual private config must not be logged or persisted with the signed manifest.
- Config is managed-AI-only with an explicit nonempty accepted model, empty env, fixed paths, UID/GID10001, exact original initialExecution tuple, original initialAgentHash and canonical publicSource. No defaults, API-key delivery, private repository broker, paused/recovery fields, custom command/path or arbitrary public URL are enabled.
- Config parsing requires independently owned `apiUrl`, `initialAgentHash` and `publicSource` expectations. apiUrl must exactly equal the actually enrolled Source endpoint, not merely parse as HTTPS. Repository selection and model/resource provenance remain actual Source responsibilities; syntax does not prove a URL is a public authorized repository.
- Plain-data, duplicate JSON key, Unicode, safe integer, canonical nonce/signature, strict unknown field and size guards precede packet property access. Expected frames are also plain canonical data: omit absent optional fields rather than inserting `undefined`.

## API

- `executionInitialLifecycleRequestSchema`, `executionInitialLifecycleCarrierSchema`, `executionInitialLifecycleResponseSchema`, `executionInitialLifecycleConfigSchema` describe strict data. For untrusted inputs, use guarded functions rather than calling a schema directly or logging raw Zod errors.
- `parseExecutionInitialLifecycleCarrier(raw, configExpected?)` checks data/canonical config/hash/size/original tuple. START requires independent config expectations. This parser does not authenticate a signature or establish an owner.
- `verifyExecutionInitialLifecycleRequest(raw, expected)` authenticates current enrolled roles and compares independently owned original selector/current authorization/initial agent or control commitment as appropriate. `expected` must come from actual server/store/Source reads, never be copied out of the packet. The return is authenticated metadata, not an effect permit.
- `verifyExecutionInitialLifecycleResponse(raw, originalFreshRequest, expected)` authenticates the response against that fresh request and actual accepted original START commitment, with only the explicit absent-START reconciliation below. A half-open current auth window must still be live; no reply renews an old effect window.
- Signing helpers are pure server primitives. They do not load production keys, fetch trust, insert nonce rows, create Root ownership or authorize SDK use.

All five request windows are original half-open windows: describe/read <=3s; provision <=120s; start/stop <=30s. Provision/start also clip to original allocation expiry. READ/STOP do not require live execution funding/model/runtime eligibility and may authenticate after execution expiry, but still require current enrolled control ownership and the exact immutable original selector. A null request commitment is strict pre-START, never a wildcard for an existing slot. A nonnull request commitment records the caller’s immutable intended START; READ/STOP responses report the actually accepted Host START, which may still be null when delivery never reached Host. Only signed READ:not-started or READ/STOP:teardown-confirmed may reconcile intended-nonnull to accepted-null. Fresh request hash/nonce, original selector, current signatures and controller/erasure proofs remain mandatory. Running, unavailable and unknown receive no exception; an existing different accepted START remains denied. The owner must establish absence under the original allocation lock, preserve the original provision/handle, never adopt the intended commitment or create a START/owner, and deny late START after STOP. Pure metadata cannot prove this absence.

## Integration still required

Actual host composition must resolve the original registered owner, allocate only its original persisted create identity, establish the actual known handle/image/RootNoAgent after allocation, then use the confirmed SDK0700 -> Root0600 -> fsync -> staging-cleanup barrier before fixed supervisor launch. Source's original TASK/create FIRST lineage and durable starting CAS precede POST; the later RUNTIME FIRST claim must recheck actual current funding/control/agent and original tuple before agent overwrite, Git/workspace, inference release or ACP. Failure/unknown taints the original instance; no replay, owner adoption, fresh selector or generic namespace fallback is allowed.

STOP means whole original-instance completed provider teardown, not turn cancellation or process-only kill. A signed wire receipt is only metadata: the owner must bind an actual completed provider operation/target/kind/time and durably persist the genuine receipt. Archive, delete acceptance, GET404, missing rows or caller-completed metadata do not establish erasure. Provider-reported background purge completion is not independent forensic physical-media wiping.

Private-package visibility does not establish an active route/client, verified image, provider logging/retention proof, runtime pin adoption or cloud availability.

## Deterministic verification

```sh
pnpm exec vitest run --no-file-parallelism packages/sandbox-core/src/execution-initial-lifecycle.spec.ts packages/sandbox-core/src/execution-initial-lifecycle-vectors.spec.ts packages/sandbox-core/src/execution-registration.spec.ts packages/sandbox-core/src/execution-admission.spec.ts
pnpm exec tsc --noEmit -p packages/sandbox-core/tsconfig.json
pnpm exec tsx --tsconfig packages/sandbox-core/tsconfig.json scripts/generate-execution-initial-lifecycle-vectors.mts
```

The ten golden cases retain the original seven byte-for-byte and add three absent-accepted-START responses. They use deterministic PUBLIC SYNTHETIC keys; they are not a genuine provider/Root outcome or an actual effect sequence. No database/cache/provider/inference is used by these tests.
