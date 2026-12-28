# sandbox

Control plane for **Ploy Sandboxes** — long-lived, Docker-backed execution
environments that a deployed worker drives via `getSandbox(env.Sandbox, id)`
(see `@meetploy/start`). Mirrors a subset of the Cloudflare Sandbox SDK.

## Local development

`pnpm dev` starts this service on **:4006** alongside the rest of the stack, and
the handler is already wired to reach it (`--external-addr sandbox=localhost:4006`).
Requirements: a running Docker daemon (Docker Desktop / OrbStack) and the DB
schema synced (`pnpm setup` / `pnpm sync`).

The first sandbox launch **auto-builds** the default sandbox image
(`infra/sandbox/default.dockerfile`, tagged `ploy-sandbox:latest`) if it is
missing — no manual step needed. The default image is not tied to a specific
tool (it currently ships the Empryo coding agent; more may be added later).
To pre-build it (avoids the first-launch delay):

```bash
pnpm sandbox:image
```

In dev, **network isolation is off** and the AI endpoint is wired automatically
(the `dev` script sets `SANDBOX_NETWORK_ISOLATION=false` and
`SANDBOX_AI_URL=http://host.docker.internal:4003/ai`), so sandboxes have plain
internet access and reach the local AI gateway. Drive it directly:

```bash
SCOPE='"scope":{"organizationId":"<org>","projectId":"<proj>","bindingName":"Sandbox","externalId":"demo"}'
curl -s -X POST localhost:4006/v1/sandboxes/demo/launch -H 'content-type: application/json' -d "{$SCOPE}"
curl -s -X POST localhost:4006/v1/sandboxes/demo/exec   -H 'content-type: application/json' -d "{$SCOPE,\"command\":\"empryo --version\"}"
```

(The org/project must exist — sandboxes are scoped to a real project.)

## Environment

| Var                          | Default               | Purpose                                                                                                                                                                    |
| ---------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                       | `4006`                | HTTP port                                                                                                                                                                  |
| `SANDBOX_AUTH_TOKEN`         | —                     | Long shared secret callers present as `Authorization: Bearer`; gates the control plane so the port can stay open without an IP firewall (set the same value on `apps/api`) |
| `SANDBOX_NETWORK_ISOLATION`  | `true` (dev: `false`) | Route egress through the filtering proxy; deny local/private IPs                                                                                                           |
| `SANDBOX_DEFAULT_IMAGE`      | `ploy-sandbox:latest` | Image used when a launch doesn't specify one; auto-built from the default Dockerfile                                                                                       |
| `SANDBOX_DEFAULT_DOCKERFILE` | (repo Dockerfile)     | Override the default image's Dockerfile path (requires `SANDBOX_BUILD_CONTEXT`)                                                                                            |
| `SANDBOX_AI_URL`             | —                     | Network-reachable Ploy AI proxy base; injected as `PLOY_AI_URL` / `ANTHROPIC_BASE_URL`. The egress proxy opens only its path (see [Egress proxy](#egress-proxy))           |
| `SANDBOX_SLEEP_AFTER_S`      | `600`                 | Idle sleep hint (stored on the sandbox)                                                                                                                                    |
| `SANDBOX_AI_TOKEN_TTL_MS`    | `86400000`            | TTL for the injected AI token                                                                                                                                              |
| `SANDBOX_EGRESS_ALLOW`       | —                     | Extra `host:port` allowlist for the egress proxy; opens every path, also on the AI host                                                                                    |

## Production

Keep `SANDBOX_NETWORK_ISOLATION` on (default): sandboxes run on an internal
Docker network whose only egress is the filtering proxy (`egress-proxy.cjs`),
which denies private/loopback/link-local/metadata addresses except for the
destinations below. Point `apps/api` at this service via `SANDBOX_URL`.

A sandbox starts only once the proxy accepts connections and has a default
route. The check runs inside the proxy container, so it opens no port. If the
proxy is not ready after 15 seconds, the launch fails with an error that holds
the last lines of the proxy's log, and the proxy container is removed so that
the next launch creates a new one. A proxy that was running before is kept if
the check itself could not run, because other sandboxes may be using it.

If the proxy container disappears while a launch waits for it, that launch
creates a new one. Two launches at the same moment share one proxy, also while
Docker is still creating its container.

### Egress proxy

`SANDBOX_AI_URL` opens its path on its host and port: with
`http://internal:80/ai`, the proxy allows `/ai` and everything below `/ai/`, and
answers 403 for any other path on that host and port. The proxy decides on the
normalised path and forwards that same path. On this host it refuses backslashes
and percent-encoded dots, slashes and backslashes (also encoded more than once),
so AI paths that contain `%2F`, such as `/ai/v1/models/openai%2Fgpt`, are
answered with 403.

- **A URL without a path** (`http://gateway:80`) opens nothing, because there is
  no path to hold requests to. The host follows the general rule: public
  addresses are reachable, private ones are not.
- **An `https://` URL** opens nothing either: its requests travel in a `CONNECT`
  tunnel, where the proxy cannot see the path. A public address works under the
  general rule. A private address is refused. Use an `http://` URL there, or list
  the host in `SANDBOX_EGRESS_ALLOW`.
- **`CONNECT` to a private AI host** is refused for the same reason, also when the
  URL is `http://`.

`SANDBOX_EGRESS_ALLOW` is the operator's own list and opens the whole `host:port`,
for plain requests and for `CONNECT`. **It wins over the path rule:** if it names
the AI host and port, every path there is reachable. Remove that entry to allow
only the AI path.

The proxy runs as a container (`ploy-sandbox-egress`, and
`ploy-sandbox-egress-build` for build sandboxes) that outlives this service. **A
container that exists already keeps the script and the settings it was created
with.** After an update of this service, or a change to `SANDBOX_AI_URL` or
`SANDBOX_EGRESS_ALLOW`, remove both containers and restart this service:

```bash
docker rm -f ploy-sandbox-egress ploy-sandbox-egress-build
```

This cuts the connections that are open through the proxy. Running sandboxes keep
their files but have no egress until they are suspended and resumed, which gives
them the address of the new proxy.

Set `SANDBOX_AUTH_TOKEN` to a long random secret (the same value on `apps/api`):
the control plane rejects any request that doesn't present it as
`Authorization: Bearer <token>`, so the port can be reachable from the API
without firewalling it to a fixed egress IP. Worker-originated calls (via the
handler) authenticate with a signed scope token instead, so the token only needs
to be shared with `apps/api`.
