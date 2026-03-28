# Standalone Builder Example

This example runs a standalone `ploy-builder` with a local Redis sidecar and a
`watchtower` container that only updates the `ploy-builder` image.

## Usage

```bash
cp infra/standalone/ploy.env.example infra/standalone/ploy.env
docker compose -f infra/standalone/docker-compose.builder.yml up -d
```

Set your remote Postgres connection in `infra/standalone/ploy.env`.
