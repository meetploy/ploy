# Request logs setting

Each project has a setting `request_logs`: `full` (default) or `off`. With `full`, nothing differs from before. With `off`, a request is only [counted for billing](request-counters.md), and nothing about its caller is stored: no address, URL, browser or visitor hash, and no time finer than the full hour.

**The setting is not finished.** The handler and the ingest routes follow it, but other places do not yet; see [Not covered yet](#not-covered-yet). No project can turn its request logs off until an operator allows it.

## For operators

### Allowing it

The API refuses `off` until this row exists. It is not part of any admin page:

```sql
insert into system_setting (id, enabled) values ('project_request_logs', true)
on conflict (id) do update set enabled = true, updated_at = now();
```

Before it is set:

1. Every running handler, internal API and worker must be of a release that has this setting, and the next release must be out.
2. Everything under [Not covered yet](#not-covered-yet) must be done.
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

## Not covered yet

- Lines the handler prints.
- Sign-in limits and addresses in Ploy Auth, and the path in error reports and alerts.
- Web and product analytics are ignored by the handler but not refused where they are turned on.
