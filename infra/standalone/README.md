# Standalone Builder Example

This example runs a standalone `ploy-builder` with a local Redis sidecar and a
`watchtower` container that only updates the `ploy-builder` image.

## Usage

```bash
cp infra/standalone/ploy.env.example infra/standalone/ploy.env
docker compose -f infra/standalone/docker-compose.builder.yml up -d
```

Set your remote Postgres connection in `infra/standalone/ploy.env`.

For isolated builds, set `BUILD_EXECUTOR=sandbox` in `ploy.env` and configure
`SANDBOX_URL` and `SANDBOX_AUTH_TOKEN` for your sandbox control plane. The default
URL uses the Docker host; use a private service address when the control plane
runs elsewhere. `BUILD_EXECUTOR_ORGANIZATIONS` optionally limits rollout to a
comma-separated list of organization IDs. See the
[sandboxed build configuration](../../apps/docs/content/self-host.mdx#sandboxed-builds)
for Docker images, Boat template pins, and resource limits.
