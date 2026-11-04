# Private scheduled binding metadata

`ScheduledEvent.platformContext` is optional public identity metadata on an existing private platform cron delivery. It is not authorization, a signature, or evidence that hosted execution is available.

The handler derives `organizationId`, `projectId`, `deploymentId`, `databaseBindings` (`bindingName`, `databaseId`) and `cacheBindings` (`bindingName`, `cacheId`, `cacheName`) from the same `WrapperConfig` used to construct that invocation's SDK bindings. It does not read these identities from a request body or caller-selected identity headers.

The existing private cron dispatcher supplies its persisted `cronBindingId`, `cronBindingName` and `cronExecutionId`. The wrapper adds the context only when the internal ingress has marked the delivery trusted and all three cron identities are present. The public ingress removes every `X-Ploy-*` header before forwarding, so a public request cannot select a scheduled invocation or platform context. Missing metadata leaves ordinary cron behavior unchanged. Ordinary fetch handlers receive no platform context.

Consumers must require complete metadata and compare the actual binding identities with their independently authenticated pins before privileged operations. `cronExecutionId` is observation metadata, not an operation nonce or replay permit. No new endpoint, credential, privilege or public HTTP operation is introduced.

Deterministic coverage: `apps/handler/src/scheduled-platform-context.spec.ts` composes the real generated wrapper with both ingress paths; `packages/tools/src/cron-trigger.spec.ts` checks the stored cron identity on the existing private dispatch.
