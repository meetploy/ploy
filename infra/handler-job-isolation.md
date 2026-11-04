# Handler background process lanes

## Finding (origin/main, 2026-11-04)

`infra/handler-entrypoint.sh` execs one workerd process under tini. The server
constructs its services on one KJ event loop (`src/workerd/server/cli-main.c++`,
`kj::setupAsyncIo()` and `server->run(...)`); CPU watchdog threads terminate budget overruns, but do not
schedule unrelated worker JavaScript on another execution thread. Separate
worker services or sockets in that process do not isolate CPU-bound code.

A local run of the pinned production binary, `v1.20261012.1-ploy.10`, confirmed
this: a finite CPU loop on one socket prevented a separate worker's HTTP/health
socket from responding for 17 seconds. It recovered when the loop finished.
The regression test retains both the blocked single-process control and the
separated-process case. It uses only generated local fixtures.

`packages/shared/src/plan.ts` permits 300 seconds of HTTP CPU and 900 seconds of
cron/workflow CPU on enterprise by default. These are CPU, not wall-time limits;
configuration can raise or disable them. The infra handler's previous liveness
check used the same event loop, every 10 seconds, with six failures and a
five-second timeout. Valid CPU work could therefore restart the handler. HTTP
readiness also fails sooner and removes the pod from rendezvous membership.

## Delivery, state, and concurrency

- `packages/tools/src/handler-affinity.ts` resolves the shared headless service,
  rendezvous-ranks ready pod IPs by the deployment host, and sends trusted
  deliveries to the owning pod's private port 8081. Fallback remains in that
  existing caller; the new ingress must never add an execution retry.
- Queue claims are plan-capped per project, with up to 100 messages claimed per
  poll and a 15-minute in-flight grace (`apps/broker/src/queue-polling.ts`).
  Workflow claims take up to 10 executions; the loop can run 50 consecutive
  invocations before yielding (`workflow-polling.ts`). Other tenants and job
  kinds can still share a process. Existing claims are not pod-wide admission.
- Current workflow runtime suspends between steps; this reduces uninterrupted
  CPU occupancy to one invocation/step, not to a short task. Older deployed
  wrappers need not have suspension. Broker workflow fetch timeout defaults to
  630 seconds, shorter than the largest default CPU allowance; unchanged here.
- Resource state remains in the broker/DB and uses the same deployment IDs,
  runtime paths, scopes, and pod owner. Process-local module globals and caches
  are **not shared between HTTP and jobs**. They are not durable state; workloads
  relying on that incidental sharing need compatibility review before enabling.

## Opt-in process separation

`HANDLER_JOB_ISOLATION=true` makes only the trusted private ingress forward cron,
queue, workflow, timer, and email deliveries through its `jobs` service binding.
That service targets loopback port 8082. Ordinary internal HTTP, service-binding
calls and asset fetches continue to the HTTP core. Headers, bodies, request IDs,
deployment pinning and responses are preserved; failures propagate without
falling back to HTTP, because delivery may already have had side effects.

Run a second container in the **same pod**, with the same image, resource bindings,
volume, and environment, using `HANDLER_ROLE=jobs`. The entrypoint binds its
private socket to `127.0.0.1:8082` and health socket to `127.0.0.1:8083`, disables
forwarding in that process, and still execs workerd for normal signal handling.
The default role is `http`; self-hosted single-process installations are unchanged.

The transport binding is held only by the private ingress worker. Public ingress
still strips all `X-Ploy-*` headers. Neither the customer global outbound worker,
the core's platform bindings, nor `PloyScopedService` gains a raw job transport.
Dynamic workers retain resource-scoped loopback services and
`disallow_importable_env`; customer code cannot select a job lane or dial loopback.

## Probe policy and remaining scope

The companion infra change keeps HTTP readiness real and unchanged. HTTP
liveness allows six minutes; the private job loop is checked with a real HTTP
request from an exec probe with a finite twenty-minute liveness window. There is
no synthetic keepalive, PID-only probe, or TCP-only probe. Exiting processes are
still restarted immediately by Kubernetes. Job readiness is not tied to its
occupied event loop; startup still proves the loop serves requests.

This is execution-thread/container separation, **not independent pod capacity**:

- Both lanes still share pod readiness during startup/restart, node resources,
  placement, rendezvous membership, rollout and HPA decisions. Reservations and
  cache memory apply separately; the proposed infra configuration doubles handler
  CPU/memory requests from 1 CPU/4 GiB to 2 CPU/8 GiB per pod.
- CPU overruns within HTTP can still block HTTP and its readiness probe. Jobs can
  still block unrelated jobs. Long queued batches, CPU contention or raised CPU
  overrides can exceed even the enlarged finite liveness windows.
- Independent job deployments need an explicit durable owner/routing contract,
  lane-aware admission/leases, backpressure that does not consume user retries,
  and independent readiness/autoscaling. Returning generic 503 for admission is
  unsafe today: queue delivery counts it as an attempt and can dead-letter work.
- Pod eviction, job process failure or rollout can interrupt work. At-least-once
  delivery/idempotency and existing broker leases remain necessary; no exactly-once
  guarantee is introduced. The existing 240-second termination grace is unchanged.

Roll out the Ploy image first, then enable the companion infra configuration only
with that image pinned. Never enable the new role against an older entrypoint;
its sockets would collide. Roll back isolation by reverting the infra change,
not by pointing the two-container manifest at an older image.

## Verification

`apps/handler/src/job-isolation.spec.ts` bundles the real public/private ingress,
starts real runtime processes, checks a CPU-bound job alongside independent HTTP
and six successful health checks, verifies the single-process blocked control,
and verifies a stopped job process is not reported healthy. Default unit runs use
the installed native runtime. On macOS, to verify the pinned Linux image binary:

```sh
WORKERD_TEST_DOCKER_BINARY=/absolute/path/to/workerd-linux-arm64 \
  pnpm exec vitest run apps/handler/src/job-isolation.spec.ts
```

Ingress unit tests cover all job kinds, legacy mode, ordinary internal HTTP,
request forwarding, missing transports and uncertain-delivery failures.
Capability tests protect the loopback transport boundary. Existing outbound,
scoped-service, broker delivery and workflow-step tests remain applicable.
