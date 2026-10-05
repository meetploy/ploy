# Ploy Instrumentation Package

This package provides OpenTelemetry tracing and request/database observability for Ploy services.

## Features

- Google Cloud Trace export and context propagation
- Ratio-based sampling through `OTEL_SAMPLE_RATE`
- Hono request spans that use bounded route templates
- Request duration and PostgreSQL pool telemetry
- Background-task spans with scoped database query tags

## Usage

```typescript
import {
  createRequestObservabilityMiddleware,
  createTracingMiddleware,
  initializeInstrumentation,
} from "@meetploy/instrumentation";

initializeInstrumentation({
  serviceName: "my-service",
  projectId: "my-gcp-project",
});

app.use(
  "*",
  createTracingMiddleware({
    serviceName: "my-service",
    ignoredPaths: ["/livez", "/readyz"],
  }),
);
app.use("*", createRequestObservabilityMiddleware());
```

Set `OTEL_SAMPLE_RATE` to a value from `0` to `1`. It defaults to `1`. Database services also use `OTEL_SERVICE_NAME`, `DB_SLOW_QUERY_MS`, `DB_SLOW_POOL_ACQUIRE_MS`, and `SLOW_REQUEST_THRESHOLD_MS`.

Sampling is decided when a trace starts, before its eventual status is known. Health probes should be excluded through `ignoredPaths` so they do not dominate the useful trace volume.
