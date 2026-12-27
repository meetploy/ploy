# Request logs setting

Each project has a setting `request_logs`: `full` (default) or `off`. With `full`, nothing differs from before. With `off`, a request is only [counted for billing](request-counters.md), and nothing about its caller is stored: no address, URL, browser or visitor hash, and no time finer than the full hour.

No project can turn its request logs off until an operator allows it.

## For operators

### Allowing it

The API refuses `off` until this row exists. It is not part of any admin page:

```sql
insert into system_setting (id, enabled) values ('project_request_logs', true)
on conflict (id) do update set enabled = true, updated_at = now();
```

Before it is set:

1. Every running handler, internal API and worker must be of a release that has this setting, and the next release must be out.
2. The proxy in front of the handler must leave out every response with `X-Ploy-Request-Logs: off` from its own logs and metrics.
3. The Redis that holds the counters must not drop keys without an expiry. `CONFIG GET maxmemory-policy` must answer `noeviction` or one of the `volatile-` policies.

Setting it to `false` later only stops further projects. Those that are off stay off, and can always go back to `full`.

### Rolling back

**While any project is off, never go back to a release without this setting.** The older release would store every request of that project in full again. Check first:

```sql
select count(*) from project where request_logs = 'off';
```

If it is not 0, fix forward.

## Changing it

`PATCH /projects/{id}/request-log-setting` with `{ "requestLogs": "off", "confirmRecordingStops": true }`. Owners and admins only. The second field confirms that requests are no longer recorded from then on.

**Turning it off deletes and changes nothing that is stored.** Stored rows stay until their normal retention ends: 3, 90 or 365 days by plan, or the organization's own `log_retention_days`. `retentionDays` in the answer has the number for the project. Turned on again, requests are recorded from then on.

`GET` on the same path returns the setting, whether it can be turned off, and who changed it when. Every member may read it. The change and its record in `project_request_logs_change` are written together or not at all.

A change takes effect within 35 seconds: the resolver keeps a host for up to 30 seconds and the handler for 5. This holds for the default cache times. `appliesAt` in the answer says until when.

## Where the cut is

1. The internal API returns the setting with the deployment of a host. The host lookup already reads the project, so there is no additional query.
2. The handler passes the setting to its tail worker with the marker of the request. For `off`, the tail sends only numbers and the full hour to `/requests/count`. Console lines of the app keep their exact time and id, but have no URL, trace id or browser.
3. The ingest routes read the setting again. A request that arrives in full for a project that is off is only counted, and no line of the internal API names it.

If the setting cannot be read, it counts as `off`. The handler then answers the visitor from its cache as before. The tail asks for the setting again with nothing but the host, and drops the event if there is no answer: the internal API would have to take it anyway.

This also applies to projects with `full`: if the setting cannot be read for longer than 35 seconds, for example because Postgres is down, their requests are counted and billed but not logged until it can be read again.

A request that reaches no deployment is treated the same for every project, because its host can belong to one that is off: a branch without a deployment, an expired pin, a deleted project. So is every file on the files origin.

Every response of such a project carries `X-Ploy-Request-Logs: off`, so that a proxy in front of the handler can leave the request out of its own logs and metrics.

### Calls between projects

- **Service bindings.** Each side follows its own setting. If the calling project is off, the row of the called one names neither the calling deployment nor anything that came with the call.
- **Public address.** Requests a worker of such a project sends to the internet lose `x-ploy-*`, `x-request-id`, `x-trace-id`, `traceparent`, `tracestate` and `x-real-ip`, and `origin` and `referer` if they name a host of the project itself. An app that passes on its incoming headers would otherwise name its caller to another project. `X-Forwarded-For` is left alone; Ploy does not store it. The called project sees the address of the handler, which all projects share.

### Our own services

Every call the handler makes for such a request to the internal API, the broker, the DB service or the sandbox service carries `X-Ploy-Request-Logs: off`, and no request, trace or attempt id. A service that calls the DB service passes the header on. With it, and also while the setting cannot be read:

- **Diagnostics.** Neither the handler nor a service sends an event.
- **Traces.** No span is recorded for the request or anything it leads to. Lookups of the resolver are never traced, for any project, because a span starts before the project is known.
- **Lines of a service** keep their message, the type and code of an error, and `method`, `route`, `status`, `durationMs` and `errorCode`. The text of an error is dropped, because it can quote a query or a host. Lines below `warn` are not written. Lines of a lookup wait until the project is known.

A new service must use `createDiagnosticMiddleware` before anything that logs, `followRequestLogs` in `initializeInstrumentation`, and `logger` from `@meetploy/logger` instead of `console`. Never do this in a service that can be called from outside, such as the API: a caller could then hide from its logs and traces with the header.

If the resolver itself fails, no diagnostic event is sent for the affected requests, whatever the setting of their project is. Its `Unhandled error` line and the platform metrics remain.

### Output of the handler's container

The runtime writes every console line to its output as well. `infra/handler-output.sh` starts it with `infra/handler-output.sed` behind it, for every project:

- **The line per request is left out.** The handler writes it for its tail worker, which reads it from the trace. It names the request, the project and the deployment.
- **Lines of the runtime itself are shortened** to the kind of the error and its place in the runtime. They can repeat the URL of a request and do not say which project it was. The stored logs still have the whole error.
- **Lines about the memory of a worker stay whole**, such as "evicted dynamic Worker from loader cache". They name only a deployment, and log metrics read them.

Lines of the handler that can name a host or a file consist of a fixed text and the type of the error unless the setting is `full` (`report.ts`). Console lines of the app stay as they are.

The runtime replaces the shell, so it gets the signals itself. If the filter dies, it is started again. When the container stops, the last lines before the end can be missing. stderr is not filtered; the runtime writes there only when it cannot start or crashes.

**A deployment that starts the runtime with a command of its own bypasses the filter.** The command must go through `/app/handler-output.sh`, which needs a writable `/tmp`.

### Ploy Auth

- **Sign-in limits** count in Redis as for every project, but under a hash of the address or email with the project's auth secret. The hash expires with the limit.
- **Hooks** get `ip: null`, also in the events that wait for delivery in `auth_hook_delivery`.
- The address is not sent to the reputation service, so "block abusive IPs" has no effect, and Turnstile is asked without it.

Sign-ups, sessions and their times are stored as before, because the app needs them.

### Web and product analytics

Both collect nothing while the setting is `off`: visits, events and identities are refused with "disabled", also those a server sends with a publish key. Their settings and what they stored stay, so both continue once the setting is `full` again.

### What is shown

The API, the MCP tools and the CLI add the counters to what is read from the logs, so the numbers of requests, errors, bandwidth and CPU time go on, per full hour. `requestLogs` in an answer says that the setting is `off`.

- Visitors, pageviews, wall time, paths, origins and lists of requests only have what was stored before.
- Status codes are known by class, such as `2xx`.
- Failed requests are the 5xx responses, with the cause `unknown`.

The dashboard says "Request logs are off for this project since …" on the pages for analytics, errors, logs and deployments. The setting itself is at Settings → Preferences → Request Logs, visible once projects may turn it off, and in `ploy api project request-logs get` and `set`. Both show the text of `packages/shared/src/request-logs-off.ts` before they ask for the confirmation.

## The search test

`vitest/request-logs/search.e2e.ts` runs the real services and sends the same traffic to a project twice, with `full` and after it was turned off. Then it searches every table, every Redis key, every database of the project and the output of every service. It takes the tables from the database, so a new one is included.

- **If it fails with "nothing about a caller is stored or written"**, something new stores what a caller brought. `requestLogMode()` from `@meetploy/logger` says in a service whether it may.
- **If it fails with "the same traffic costs the same"**, a project that is off pays more or less than one with `full`.
- It looks at the end, so it does not see what is stored for a moment only. Email, passkeys, sign-in with a provider, web and product analytics, the cache of Next.js, sandboxes and vector databases are not part of its traffic.

Run it with `E2E_TEST=true WORKERD_BIN=<path> pnpm vitest run -c vitest/vitest.e2e.config.mts vitest/request-logs/search.e2e.ts`. `infra/install-workerd.sh` installs the runtime; without `WORKERD_BIN`, the request over the CPU limit is left out.
