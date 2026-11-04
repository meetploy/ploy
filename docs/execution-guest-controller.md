# Complete Root controller bundle and fixed entry

The new `execution-guest-controller-main.ts` entry provides a complete, self-contained guest artifact for the private recipient transport. It is **not selected by the legacy installer**, registered as a new image/recipe pin, deployed or enabled. Its install-time public snapshot does not establish current registry, provider or execution authority.

## Build and internal API

`pnpm build` builds workspace dependencies and emits `apps/sandbox/dist/guest-controller/controller.mjs` plus `manifest.json`. After dependencies are built, `pnpm --filter sandbox controller:bundle` regenerates this artifact only. `scripts/build-execution-guest-controller.mjs` accepts an optional output directory for reproducibility verification. The manifest binds the complete program SHA-256, byte count, Node 22 target, source input hashes and external imports; only Node builtins may remain external. The program is bounded to the recipient kernel's 1 MiB protected-helper limit. No runtime NPM installation, fixture input, signing private key or dynamic helper-module staging is needed.

Internal exports `executionGuestControllerInstallSchema` and `executionGuestControllerPublicBootstrapSchema` define the new input; there is no package or HTTP export. Installation consumes:

```
{
  version: 1,
  authorityClass: "root-controller-bootstrap",
  assignment: { organizationId, projectId, allocationId, attemptId, epoch,
    bootId, physicalId, scopeHash, recipeSha256, absoluteDeadline },
  publicBootstrap: { trust: ExecutionRegistrationPublicTrust, operatorOrigin },
  challenge, challengeIssuedAt
}
```

`recipeSha256` must already be the new attempt's explicit full-artifact pin. The public trust must be derived by the platform service from its independently reread, current scoped enrollment under the actual allocation lock and Source admission guards. `operatorOrigin` is a separately approved immutable **server-only** canonical HTTPS origin, never Source's `backendOrigin`, an AI gateway, caller/RPC JSON or an invented environment default. No live origin configuration/resolver is supplied by this change. Missing trusted operator configuration must leave the new installer/factory unavailable. The only agreed future read namespace is `/execution-backends/root-control-trust` and `/execution-backends/root-control-use`; neither route is mounted here.

## Guest behavior

The Root-only `install` command reads its bounded input on stdin and verifies the entire protected program before admission. It permanently reserves the private directory, writes Root 0400 exclusive files and fsyncs the public snapshot commitment into its own immutable intent. `serve` independently reopens those files, generates its own Root/controller UUIDs, records the actual PID/start and full program digest, and starts exactly one recipient RPC in that same process. No key, Root identity or state is injected by the test driver or RPC payload. Restart, partial installation and unknown acknowledgement never reinstall or rekey.

The existing registration `observe` operation remains separate: it reports only the historical controller-ready shape with all execution capabilities false, and rejects live UID 10001 or 10002 actors. The recipient metadata operation does not claim `noAgent` or advertise an execution capability.

The installed fixed command is `node /run/ploy/execution-controller/controller.mjs recipient-rpc <canonical-staged-UUID-path> <lowercase-SHA256>`. It invokes the bounded public-file bridge, validates the actual Root process/helper state before and after, retains its own original wall/monotonic delivery window and emits only the typed metadata response. Errors are fixed unknown frames; no request body, ticket, private key or environment is echoed. The complete installed program—not a separately replaceable RPC module—is hash-pinned.

## Verification and remaining gates

Six focused cases include five actual network-disabled Linux fixtures and a two-output-directory byte-for-byte deterministic build. They exercise actual installation/own-process boot, fixed CLI observation, replay/reinstall denial, wrong full-program digest, invalid/cross-scope public bootstrap, registration rejection while an actor exists, separate metadata availability, Root-only snapshot commitments and helper tampering. Synthetic signer private keys remain on the host; guest bootstrap contains only public trust. Run with `RUN_EXECUTION_GUEST_KERNEL_TESTS=1 pnpm exec vitest run apps/sandbox/src/execution-guest-controller-main.spec.ts --no-file-parallelism` after building dependencies.

The guarded recognized-bundle runtime/service adapter, authoritative server operator configuration, actual known provider-handle joins, host-owned ticket issuance/registry, one-shot execution-handle integration, genuine completion/current-row producer, positive Source ACK and hosted isolation remain separate requirements. No old attempt binding/helper pin is rewritten, and no main merge, production configuration, provider operation or cloud activation follows from this artifact.
