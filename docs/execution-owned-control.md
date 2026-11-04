# Private fresh-control provenance capture

This unit is **unmounted, PENDING provenance only**, not a Root permission, dispatcher, provider operation, completion receipt or Source ACK.

## Exact boundary

The existing `claimExecutionControl(raw, options)` wire result remains the same six fields, including `runtimeAvailable:false`. Its default path does not collect a private body or change legacy timing. The new private package facade `@meetploy/sandbox-core/private-control-claim` exports only `OwnedExecutionControlClaimReceiver` at runtime, plus internal types; nothing is added to the main index, agent SDK or an HTTP route.

`claim(raw)` follows the actual authenticated fresh receiver path: verify the full original signed assertion, independently authenticated Source authorization and plan/body, then write the original full assertion hash and exact single intent in the same CAS. Only after `withAllocationLock` successfully commits, releases and passes the original postcheck can a per-instance opaque marker be minted. `take(ownMarker)` deletes that marker before every fallible freshness check and returns deeply frozen original JSON exactly once. It never accepts a copied receipt, serialized marker, another receiver's marker, duplicate, unknown COMMIT/release acknowledgement or reconstructed database intent. No private signer is retained in the captured data.

The private data includes the original full request/business body, verified complete Source authorization/plan and operation/revision/stable hash, issuer, parent, before/after attempt and claim, and original wall/monotonic windows. It stays in process memory: no database, wire or log stores the private body. Source proof/plan expiries can only shorten the original window, including its monotonic deadline; timer shortening never resets on another read. A retained fault first showed a 50 ms Source authorization could leave owned capture pending on hung plan I/O until the old 250 ms timer; the new owned-only timer clips the same original budget. Legacy timing is not widened or silently changed.

## Actual Host factory

`PrivateOwnedExecutionControlService` closes over the imported actual `executionLedgerStore` singleton and privately constructs its own receiver. Its constructor accepts only trusted server request-signer resolution and optional server/test transport; caller Store, receiver, marker, receipt, context, clock and authorization flags are rejected. Generic Core/FakeStore brands alone have no Host authority.

After consuming its own fresh marker, the factory reacquires the actual allocation lock and checks the actual HELD parent, sole original intent, exact post-CAS=pre+1, full captured postrow and all non-CAS fields, current issuer/registration/workspace/pins and original deadline. These checks may deny, never adopt an old intent. The original Source wall/monotonic window also bounds lock waiting and all asynchronous postchecks. A retained actual-PG fault first showed the factory could remain pending beyond that window while the postclaim lock waited; timeout now permanently latches closed, so restoring a test clock or releasing the wait cannot resume work or mint a handle.

The returned Host handle is another empty process-private WeakMap identity. `consumePending` deletes it before checking all original bounds and yields private context once, conservatively within the original Source window. The context is historical authenticated provenance—not a claim that registry/resource state remains current after the check. Any future fixed Root-use producer must independently revalidate current issuer, Root, Source and resources under its fresh <=250 ms window and the same original claim/cap/allocation bounds. There is deliberately no `activate`, ACTIVE state, caller dispatch callback or Root effect API.

## Verification

Generic receiver tests exercise fresh versus forged/duplicate/serialized/foreign/expired markers, COMMIT loss, lock-release expiry, body immutability and short proof/plan windows. Actual PostgreSQL cases use the real store/lock/CAS with synthetic signed Source responses: successful pending capture, lost COMMIT acknowledgement, postrelease issuer drift, postcheck expiry and hung lock waiting. These are database provenance tests, not native/provider isolation or actual Source/Root effect proofs.

Private config delivery, genuine Root dispatch handles/current-source producers, authenticated fixed delivery and per-use Root gates, Source FIRST-claim proof consumption, actual completed bootstrap/current-row facts, positive Source ACK, metadata renewal and hosted isolation remain separate. No live origin, image/attempt pin, deployment, route, provider or capability is enabled here.
