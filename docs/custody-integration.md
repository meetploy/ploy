# Offline broker/private-custody integration

This is an offline source and migration-graph candidate, not production DDL/merge/image permission, hosted proof, native compatibility or vendor approval. Original PR 644 and PR 645 heads remain unchanged.

## Source ancestry and graph

- Exact main baseline: `40e20981d595e253e0b481d3448eadd4dd24514f` (646 fingerprint fix).
- Reviewed broker source: `9a7ec175d616184dbf8615c8b3158e4a4df2f452`.
- Reviewed private-custody source: `fab760163f9c6e250c11ef40547b6435c1c973dd`.
- A new feature worktree normally merges baseline, broker, then private custody; neither frozen PR/history nor main is rewritten.
- Applied `20261031141528_cloud_foundations` and `20261031164526_sandbox_creation_attempts` are preserved byte-for-byte.
- First unapplied migration `20261031180716_repository_broker` and its generated snapshot are preserved byte-for-byte from broker source. Its snapshot is `dba51dcf-658c-4243-a92e-f659febc466c`, parent `ffc6989f-ee5a-4c85-9527-20e6bb34b35b`.
- Only the still-unmerged/unapplied private `20261031174846_private_profile_execution_leases` folder is replaced in this integration branch. The real generator produced `20261031204649_private_profile_execution_leases`, snapshot `dbd676ec-4273-4044-a522-cc0b1ff72388`, whose sole parent is broker `dba51dcf-658c-4243-a92e-f659febc466c`.
- The new private snapshot contains all seven broker/private tables. Its SQL adds only the four private tables, their indexes/FKs and nullable `sandbox.protected_lease`; there are no broker-object or applied-object DROPs. No snapshot was hand-edited.

Original individual-head green checks do not approve this new source/graph. Readiness requires fresh local PostgreSQL, full checks/current-head CI, independent integrated review and new exact manifests. Only the parent production-schema executor may request/execute a separately approved tracked schema-first rollout.

## Route union and scope boundaries

`apps/api/src/routes/index.ts` keeps both service imports and both registrations. `createRepositoryBrokerPublicGateway` mounts native consent/identity endpoints only under `/repository-broker`. The ordinary platform session middleware remains between that public namespace and `/projects/.../private-profiles`, `/execution-leases` and private capability/proof routes. Private operations still enforce project organization and owner/admin membership; native identity, broker service and broker task credentials do not confer that authority.

`custody-gateway-integration.spec.ts` exercises the real namespace wrapper and private route factory with a deterministic platform-auth boundary: public native identity remains accessible without membership; all three non-operator credential classes are denied private custody; a platform operator still reaches the exact organization-manager check. These are integration fixtures, not live authentication or provider proofs.

## Lock/call-order source inspection

- Broker publication pins one API-process database connection with `withRepositoryBrokerConnection`. It commits dispatch intent before its transaction, then takes native-client, organization, project, service-broker and grant share locks, task/operation lease update locks, and installation/repository share locks. Its external publication is bounded and fenced on loss of that same connection. Consent supersession commits its transaction before per-lease credential cleanup.
- Private custody takes a sandbox-process session advisory connection lock keyed by `[private-profile,project,owner,connection]`. Initialization/cleanup then obtains the sandbox lifecycle advisory lock keyed by `[sandbox,project,externalId]`; private persistence is short/autocommitted or short transactional, not one rollback-able transaction across remote provisioning/erase polling.
- Broker grant/publication code does not acquire the private-custody or sandbox lifecycle locks or invoke custody initialization/cleanup. Private custody does not acquire broker publication/grant locks or invoke broker credential issuance/publication. Ordinary actor execution starts only after lifecycle setup is released; protected initialization/cleanup executes fixed platform control, not an untrusted actor callback into the broker.
- Shared organization/project FK reads are not a new inverse acquisition path. This inspection does not constitute an arbitrary-load liveness guarantee; the independent integration reviewer must assess the union and actual fresh-PG tests.

Broker authorization/revocation, private actor admission/revocation and physical provider-storage erasure remain separate authorities. Neither side's acknowledgment stands in for the other's cleanup. A coordinator must preserve uncertainty and await the appropriate actual cutoff/completed-erase receipt before credential/canonical handoff. Integration does not add an implicit cross-service atomic transaction or replay path.

## Verification boundary

All tests use synthetic local fixtures. PostgreSQL migration/lifecycle/erasure results, preserved-file checksums, exact final Git ancestry and current-head CI are recorded in the integration manifest, not inferred from sibling timestamps or pre-integration checks. No actual user profiles/credentials, production Boat key, direct hosted SDK mutation or paid inference belongs in this preparation.
