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

1. Every running Ploy service must be of a release that has this setting, and the next release must be out.
2. Everything under [Not covered yet](#not-covered-yet) must be done.
3. Redis must be version 7 or newer (`INFO server`, `redis_version`). An older one refuses the ids of `live_log_anonymous_stream` and `db_usage_log_anonymous_stream`, and the console lines and database usage of these projects would be lost, the usage unbilled.
4. The Redis that holds the counters must not drop keys without an expiry. `CONFIG GET maxmemory-policy` must answer `noeviction` or one of the `volatile-` policies.

Setting it to `false` later only stops further projects. Those that are off stay off, and can always go back to `full`.

### Rolling back

**While any project is off, never go back to a release without this setting.** The older release would store every request of that project in full again. Check first:

```sql
select count(*) from project where request_logs = 'off';
```

If it is not 0, fix forward.

## Changing it

`PATCH /projects/{id}/request-log-setting` with `{ "requestLogs": "off", "deleteStoredRequestData": "DELETE" }`. Owners and admins only. The second field confirms that the stored request data is deleted for good; without it the change is refused. `full` needs no confirmation.

In the dashboard, **Settings → Preferences** links to the page of the setting, and in the CLI it is `ploy api project request-logs get|set|restart-cleanup`. Both show the same list first: what is deleted, the exceptions, and what it costs (`REQUEST_LOGS_OFF_SECTIONS` in `@meetploy/shared`). Only then they ask for the confirmation. Without a terminal, the CLI needs it as `--delete-stored-request-data DELETE` and `--turn-off-analytics`. **Whoever changes what "off" does must change this list too.** The card in the preferences is hidden until an operator allows the setting.

If web or product analytics are on, the change also needs `"turnOffAnalytics": true`; see [Web and product analytics](#web-and-product-analytics).

`GET` on the same path returns the setting, whether it can be turned off, which analytics are on (`analyticsInUse`), and who changed it when. Every member may read it. The change and its record in `project_request_logs_change` are written together or not at all. Changes keep their exact time, because they are about the member who made them and not about a caller.

A change takes effect within 35 seconds: the resolver keeps a host for up to 30 seconds and the handler for 5. This holds for the default cache times. `appliesAt` in the answer says until when.

## Where the cut is

1. The internal API returns the setting with the deployment of a host. The host lookup already reads the project, so there is no additional query.
2. The handler passes the setting to its tail worker with the marker of the request. For `off`, the tail sends only numbers, the full hour and, if the request failed, the category of the failure to `/requests/count`. Console lines of the app are kept with a random id and the full hour, without URL, trace id or browser.
3. The ingest routes read the setting again. A request that arrives in full for a project that is off is only counted, and no line of the internal API names it.

If the setting cannot be read, it counts as `off`. The handler then answers the visitor from its cache as before. The tail asks for the setting again with nothing but the host, and drops the event if there is no answer: the internal API would have to take it anyway.

This also applies to projects with `full`: if the setting cannot be read for longer than 35 seconds, for example because Postgres is down, their requests are counted and billed but not logged until it can be read again.

A host that serves nothing can belong to such a project as well: a branch without a deployment, an expired pin, a deleted project, or a file on the files origin. The lookup says so in its 404, or with the storage; a storage counts as `off` if one of the projects that use it is.

Every response of such a project carries `X-Ploy-Request-Logs: off`, so that a proxy in front of the handler can leave the request out of its own logs and metrics.

### Calls between projects

- **Service bindings.** Each side follows its own setting. If the calling project is off, the row of the called one names neither the calling deployment nor anything that came with the call.
- **Public address.** Requests a worker of such a project sends to the internet lose `x-ploy-*`, `x-request-id`, `x-trace-id`, `traceparent`, `tracestate` and `x-real-ip`, and `origin` and `referer` if they name a host of the project itself. An app that passes on its incoming headers would otherwise name its caller to another project. `X-Forwarded-For` is left alone; Ploy does not store it. The called project sees the address of the handler, which all projects share.

### Markers for the tail

The handler tells its tail worker which project, call and attempt an event belongs to with `node:diagnostics_channel` (`trace-markers.ts`). Unlike a console line, this never reaches the container's output. Events of customer code reach the tail through an entrypoint of their own (`UserWorkerTail`), so an app that publishes the same cannot be taken for the handler.

### Output of the handler's container

The runtime writes every console line to its output as well, with the exact time. For a request whose setting is not `full`:

- **Lines of the app** are left out of the output. They get the tag `[__hidden__]` instead of `[__worker__]`, and `infra/handler-output.sed` drops them. What is stored of them stays the same. The tag is set with every request, so it also applies to a worker that was loaded with `full` when the setting cannot be read.
- **Lines of the handler** consist of a fixed text and the type of the error (`report.ts`). Lines from before the setting is known wait for it. They keep their time, but say neither whose request it was nor what it asked for.

Lines of the runtime itself can repeat the url of a request or the text of an app's error, and do not say which project it was. `infra/handler-output.sed` therefore shortens them **for every project** to the kind of the error and its place in the runtime. The stored logs of a project have the whole error.

`infra/handler-output.sh` starts the runtime with the filter behind it. The runtime replaces the shell, so it gets the signals itself. If the filter dies, it is started again and no line is lost. When the container stops, the last lines before the end can be missing. stderr is not filtered: the runtime writes there only when it cannot start or crashes. **A deployment that starts `workerd` with a command of its own must go through this script too.** The script needs a writable `/tmp`. `pnpm dev` runs without the filter.

### Console lines, errors and alerts

A line an app logs is stored as before, because the app decides what is in it. What Ploy adds is cut: a random id, no URL, trace id, browser or workflow run, and the full hour in every column, also in those for storing and billing. Of a line the handler itself logs, only the first part is kept ("fetchAssetFromS3 error"), because the error can name the requested file. For an uncaught error, the handler answers itself, so that the answer can carry the header, and writes `[handler] Uncaught error` in place of the line the runtime would report. The price stays the same that way.

- Until they are stored, these lines wait in a Redis stream of their own (`live_log_anonymous_stream`). The id of a stream entry is usually the exact time; here it is a running number. The same goes for `live_log_anonymous_dead_letter`, which keeps lines that could not be stored. While a line waits for a repeated attempt, Redis knows when a worker last read it. After that it only knows, across all projects, when a worker last read the stream.
- `live_log.sequence` numbers these lines per deployment, so that they keep their order within the hour. It is empty for lines of projects with `full`. `live_log_sequence` holds the last number.
- `processed_at` stays empty, because the hourly aggregation finds new lines by its exact time. Errors are added to the hourly counts when they are stored instead.
- Billing charges the same per line. It writes the full hour, and neither changes `updated_at` of the organization nor logs a line.
- A time range covers every line of an hour it touches: "the last 5 minutes" shows the lines of the whole hour. Filtering by a trace id finds nothing, so the pages of a cron run or a workflow run show no lines.
- Failures Ploy logs itself (cron runs, workflows, queues, email, auth hooks) follow the same rule and do not say which run failed.
- Error issues have no path and no trace id. First and last seen are the full hour.
- **Error alerts wait for the full hour.** The lines of an hour are scanned once it is over, and again until 15 minutes later for lines that were stored late. An alert is therefore sent up to about 65 minutes after the error. Rules that ignore a path never match. Alerts about failed deploys are not affected.

### Our own services

Every call the handler makes for such a request to the internal API, the broker, the DB service or the sandbox service carries `X-Ploy-Request-Logs: off`, and no request, trace or attempt id. A service that calls the DB service passes the header on. With it, and also while the setting cannot be read:

- **Diagnostics.** Neither the handler nor a service sends an event. Events of the handler wait until the setting is known.
- **Traces.** No span is recorded for the request or anything it leads to. Lookups of the resolver and AI requests are never traced, for any project, because a span starts before the project is known.
- **Lines of a service** keep their message, the type, code and stack of an error, and `method`, `route`, `status`, `durationMs` and `errorCode`. The message of an error is dropped, because it can quote a query or a host, except for a few that only name an outage. Lines below `warn` are not written. Lines of a lookup wait until the project is known.

A new service must use `createDiagnosticMiddleware` before anything that logs, `requestLogs` in `initializeInstrumentation`, and `logger` from `@meetploy/logger` instead of `console`. Never do this in a service that can be called from outside, such as the API: a caller could then hide from its logs and traces with the header. The API uses `createUndecidedRequestMiddleware` for the paths of its AI gateway instead, which ignores the header.

If the resolver itself fails, no diagnostic event is sent for the affected requests, whatever the setting of their project is. Its `Unhandled error` line and the platform metrics remain.

### Queue messages

A row in `queue_message` or `queue_message_delivery` has a random id and the full hour in every column. Two times are exact while the work needs them:

- `visible_at`, when a message is due, until it is delivered.
- `visible_at` and `updated_at` during a delivery, to notice a broker that stopped.

The update that ends a message (delivered, or given up) rounds them in the same statement, so there is no step in between where a broker could stop and leave them behind. If it stops during a delivery, another one takes the message after its visibility timeout, but at least 15 minutes, as before. A message then waits for its next attempt or is given up. An app can postpone an attempt by at most 12 hours, and a message is given up after `max_attempts`.

- A message whose project was deleted is given up when it is due, and one whose queue is gone right away. Both are rounded.
- Work of an organization that has reached its usage limit waits, and keeps its due time as long.
- The setting is read when a message ends, so messages sent before it was turned off are rounded too. Only their id still contains the time; it is replaced [when the stored data is deleted](#queue-messages-runs-timers-and-email).
- **What it costs:** `timestamp` of a message that an app receives is the full hour. In lists, messages of the same hour have no order.
- The broker logs no line and no span for a delivery that worked. A line about a failure names neither the message, the queue nor the error.

### Workflow runs

`workflow_execution` and `workflow_step_execution` get random ids and no trace id. While a run is going on, its rows keep the exact times the work needs, and `updated_at` is always the full hour:

- `created_at` of the run until its first dispatch, as its place in the line.
- `started_at` and `dispatched_at` of the run and `created_at` of a running step, for the time limits and to notice a broker that stopped. `started_at` also stays while the run sleeps.
- `resume_at`, and the same time in the output of the `step.sleep()`, while the run sleeps.

The statement that ends a run (`settleExecutions()`) rounds all of it, in its steps as well, and removes `trace_id`, `resume_at` and `dispatched_at`. A step is rounded when it ends, and a sleep that is over with the next dispatch.

| How a run ends                                        | Rounded at the latest                                                            |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| Completed, failed or cancelled                        | at that moment                                                                   |
| Broker or handler stopped                             | after the time limit of the step or the run, or when another broker continues it |
| Project deleted, or its workflow gone                 | about a second later                                                             |
| Completion could not be confirmed, so the run is held | after 100 minutes (`WORKFLOW_STALL_TIMEOUT_S`), although the run stays held      |

- Work of an organization that has reached its usage limit waits, and a run that has not started keeps its `created_at` as long.
- Runs triggered before the setting was turned off are rounded when they end. Their id still contains the time until it is [replaced](#queue-messages-runs-timers-and-email), two to four hours later.
- **What it costs:** the start and end of a run are full hours, so the API answers `null` for its duration; steps keep theirs. In lists, runs of the same hour have no order. A cancelled run starts no further step, while with `full` it goes on in the background.
- What the broker logs follows the rules for queue messages.

### Cron runs and timers

A row in `cron_execution` has a random id. `scheduled_time` and `triggered_at` are exact while the run is going on, because the app is told its scheduled time, a second broker must not start the same one, and a run that never reports back must be noticed. The update that ends a run rounds them.

A waiting row in `timer_entry` keeps only its due time (`scheduled_time`). While it is being delivered, `claimed_at` says until when no other broker takes it. The update that ends a timer rounds both.

| What happens                                          | Rounded at the latest                                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Cron run completed or failed                          | at that moment                                                                                     |
| Broker stopped during a cron run, or its cron is gone | after 60 to 65 minutes, by `failAbandonedCronRuns()` of the next broker                            |
| Timer fired, or it has no host                        | at that moment                                                                                     |
| Timer deleted by the app                              | the row is deleted                                                                                 |
| Timer repeats, or its delivery failed                 | it waits again, with the time of the next round or attempt (5 seconds later, as often as it fails) |
| Broker stopped during the delivery of a timer         | taken again after 60 seconds                                                                       |
| Project or organization of a timer deleted            | when it is due, or within 5 minutes by `cancelTimersOfDeletedProjects()`, however far away that is |

- `project_cron_binding.last_triggered_tick` keeps the exact second of the last scheduled run, so that none runs twice. It follows from the schedule of the cron and says nothing about a caller. Runs started by hand do not change it.
- The id of a timer is chosen by the app and stays as it is.
- Runs and timers from before the setting was turned off are rounded when they end. The id of such a cron run still contains the time until it is [replaced](#queue-messages-runs-timers-and-email), at most an hour later.
- **What it costs:** the times of a run in the dashboard and the API are full hours, and runs of the same hour have no order. The duration stays exact.
- What the broker logs follows the rules for queue messages.

### Email

This covers email the app sends, the sign-in email of Ploy Auth, and email the app receives. Rows in `email_message`, `email_inbound`, `email_delivery_notification`, `email_compose_dispatch` and `email_reply_relay` get random ids and the full hour in every column. So does a block in `email_suppression` that a bounce or complaint about such an email causes. One time is exact while the work needs it: `next_attempt_at`, when a received email or a notice is tried next.

- `updated_at` is set by the schema (`updatedNowSql()`), so no update can forget it. It also stays the full hour if the project was deleted while the row is kept.
- `provider_message_id` is a hash (`sha256:…`), because the id of the provider contains the time in milliseconds. Its events are matched by the hash.

| What happens                                               | Rounded at the latest                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Email sent, failed, delivered, bounced or reported as spam | stored that way from the start                                                      |
| Received email delivered, rejected, dropped or failed      | at that moment                                                                      |
| Received email waits for its next attempt                  | after 4 attempts, and up to 3 waits for a sending limit of at most about a day each |
| Worker stopped during the delivery of a received email     | taken again after 5 minutes                                                         |
| Notice about a failed delivery                             | when a worker starts to send it, or after a day if it cannot be sent                |

What stays as it is:

- **Sender, recipient and subject**, which are the email log of the project. Rows of sent email are never deleted; those of received email after 30 days.
- **`message_id` of a received email**, which its sender chose and a reply has to quote, and the ids in `email_reply_relay` for the replies of a conversation. Such an id can contain the time.
- **The reason of a bounce or refusal**, in the words of the recipient's server or the provider. Some servers put a time or an id of theirs into it.
- **The provider, the recipient's server and the stored original** of a received email (14 days in the file storage) are outside Ploy and know the exact time.
- Sending limits are counted in Redis for an hour per recipient (hashed) and for a day per project. Until then, the expiry of a counter tells when it was started.

What it costs:

- Lists show the full hour, and emails of the same hour have no order.
- After somebody lifts the block of an address, a late bounce of an email sent before, but in the same hour, blocks it again. With `full`, Ploy can tell them apart.
- The limits for bounces and complaints count from the full hour, so up to an hour of email right after an approval is not counted.

### Usage of databases, queues and workflows

A call still writes one usage row with its price, so bills do not change. The row gets a random id that appears nowhere else, and the full hour in every column.

| Table                      | What differs                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `queue_usage_log`          | id and full hour                                                                                              |
| `workflow_usage_log`       | id and full hour                                                                                              |
| `db_usage_log`             | the same, also in `processed_at`, `billed_at` and `insights_processed_at`                                     |
| `query_insights_aggregate` | id, and `created_at`, which is the time of the first call of an hour. The rest is added up per hour as before |
| `query_plan_sample`        | id and full hour. At most 5 plans per query and round of the job are kept, instead of per minute              |

There are no usage tables for state, cache and file storage. What they keep is described under [Cache and state](#cache-and-state).

- **A database that several projects use counts as off if one of them is off.** The worker finds that out through `project_database_binding` when it stores the usage. Until then, usually about a second, the call of a project with `full` waits in Redis with its exact time.
- The database service queues the calls of projects that are off in a stream of its own, `db_usage_log_anonymous_stream`, whose ids are numbers instead of times. An entry that is given up after many attempts goes to `db_usage_log_anonymous_dead_letter`, without an exact time.
- With `full`, usage that waited for more than 5 minutes is dropped unbilled. The age of an entry that only has its full hour is not known, so it is always billed.
- SQL comments are removed from the statements of query insights, because libraries put routes and trace ids there. Values were replaced with `?` already, now also numbers like `0x1F` and `1e5`. A project with `full` sends its statements with their comments: if its database counts as off, statements that contain one do not appear in query insights.
- Billing takes the credits without a log line and without touching `updated_at` of the organization.
- A database provider outside Ploy (Turso) knows the exact time of a statement.

### Cache and state

The value an app stores is its own. What Ploy adds is an expiry and, for the caches in Redis, when an entry was written, to find the oldest one when space runs out.

| Where                                     | With request logs off                                                                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cache, time of the write                  | full hour                                                                                                                                                   |
| Cache, expiry                             | exact until then. Redis removes the entry, and the sweep removes its accounting within 10 minutes                                                           |
| State, expiry                             | exact until then. The sweep of the broker deletes the entry within an hour (`clearExpiredStateEntries()`)                                                   |
| Next.js, last write of a deployment       | full hour                                                                                                                                                   |
| Next.js, a page or a fetch that is cached | exact while it is cached, at most 7 days (`NEXTJS_CACHE_MAX_ENTRY_TTL_MS`). Next.js needs the time it was made to tell whether it is stale                  |
| Next.js, a tag that was revalidated       | exact for 30 days (`NEXTJS_CACHE_TAG_TTL_MS`), to tell which pages are older. Without space for another tag, the same goes for one mark for a whole project |

- **State** keeps an expired entry of a project with `full` for good: no app can read it, but it stays in the database with its exact end. `state.clear_expired` is set before the first entry of a project that is off gets an expiry, so a broker that stops in between leaves none behind. From then on the sweep deletes the expired entries of that state, also those of other projects that use it, and also after the project was deleted or changed back. Nobody pays for it.
- A state that cannot be reached is tried again with the next sweep.
- **What it costs:** if an organization reaches its cache limit, entries of the same hour are not removed in the order they were written.
- What was written before the setting was turned off keeps the exact time of its write until the entry is written again, removed, or the stored data is deleted.

### AI

An AI request writes a row in `internal_usage_log`, which is billed, and a line in the logs of the deployment. Both keep the model, the tokens, the price, the status, the duration and the AI route. With request logs off:

- Each has a random id of its own and the full hour in every column. The row does not lead to the line.
- Neither has the request id, the tenant, task and grant of a delegated token, or the labels an app sends as `x-llmgateway-*`, because an app can put a user there. **What it costs:** AI usage cannot be told apart by label or tenant.
- They wait in a stream of their own, `ai_usage_anonymous_stream`, whose ids are numbers. If Redis refuses an entry, it is written to Postgres directly, as before.
- Billing works as for databases.
- Whether a request may be named is known once the gateway has read the project of its token. Until then its lines wait, in the internal API and in the public one.

**LLM Gateway is outside Ploy.** It gets the prompt, and keeps the exact time of each request. For a project that is off, Ploy only tells it the organization, and sends on no header but those that steer the AI call (`STEERING_HEADER` in `ai-gateway.ts`). What an app itself puts into the body, such as a `user` field, still arrives. **What it costs:** `x-session-id` and `x-session-affinity` have no effect, so requests of one session can reach different providers and find less in their prompt cache.

`ai_delegation` has a row for each delegated token. The token itself is signed and holds its exact expiry, so the row does not need it:

- `expires_at` is the end of the hour in which the token expires, `created_at` and `revoked_at` are full hours, and the names of tenant and task are empty.
- `rate_window_start` says how long before the expiry of the token the current window started, as a time before 1970. Nobody can turn that into a time of the day without the token.
- **What it costs:** another deployment of the project can settle an expired token only after the end of that hour. The deployment that issued it can do so at any time.
- A token issued before the setting was turned off keeps its exact times until the stored data is deleted. Only its `revoked_at` is rounded.

Usage of the AI in Ploy's own dashboard, such as the agent and the SQL assistant, is about the member who used it and stays as it is.

`runProjectWork()` keeps the lines and spans of work that a background task finds quiet, and `storedTimeSql()` does the rounding.

### Ploy Auth

The address of a caller reaches the internal API in a header. With request logs off (`anonymous` in `AuthRuntime`) it stays in the memory of that process:

- **Limits** per address, per email, per provider account and per session are counted by `createMemoryRateLimiter()` instead of Redis. It holds 100,000 counters for all these projects together and then forgets the oldest. **What it costs:** each replica counts for itself, so a limit is weaker by the number of replicas, and a deploy starts over. This includes the password attempts against one account and the emails sent to one address.
- **Guesses of an emailed code** are still counted in Redis, so five stay five. The key has the random id of the code and goes away when the code expires.
- **Abusive addresses** are not blocked, because AbuseIPDB would get the address and Redis would keep it for a day. The API refuses to turn `blockAbusiveIps` on. It is on by default, so a project usually has it on already; it is then ignored.
- **Cloudflare Turnstile** gets the token without the address. The browser itself still loads the widget from Cloudflare, which is outside Ploy.
- **Auth hooks** get `ip: null` and the full hour in `occurredAt`, `user.createdAt` and `user.updatedAt`.
- **Analytics identity** (`/_ploy/auth/analytics/*`) is disabled.

`auth_hook_delivery` keeps the event of an after hook until it is delivered. Its row has the full hour in every column but `next_attempt_at`, which is exact while the event waits:

| How an event ends            | Rounded at the latest                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| It is delivered              | The row is deleted                                                                 |
| It fails for good            | With the 10th attempt, about two days later. The row is deleted after another week |
| The process stops in between | The worker's next run takes it, at the earliest a minute after the attempt began   |
| Hooks are turned off         | The row is deleted when it is due                                                  |
| The project is deleted       | It fails for good as above, or its row is deleted with the project before that     |

An event that was stored before the setting was turned off loses its address and exact times with its next attempt.

Two entries stay in Redis because they name no caller: which deployment uses Turnstile, and whether the mail servers of an email domain are disposable. Their expiry would tell when they were written, so they end at a full hour (`cacheSeconds()`).

The tables of Ploy Auth are in the project's own database. With request logs off, every time in them is a full hour, from the first write on (`stored-times.ts`): when something happened is cut to the start of the hour. When something ends follows from that hour and its duration alone (`storedEnd()`): a code that lasts 10 minutes would otherwise tell whether it was asked for late in the hour. What has to be exact for a moment never gets there. It is a **mark** in Redis (`AuthMarks`), which goes away by itself, also if the process that set it stops:

| What                                             | How its exact end is known                                                         | At the latest gone after |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------ |
| Sign-in link                                     | The link itself says so, signed                                                    | Never stored             |
| Emailed code                                     | Mark with the random id of the code                                                | 10 minutes               |
| Replaced refresh token, which may be retried     | Mark that also holds the new pair, encrypted                                       | 10 seconds               |
| Recent sign-in, to link another account          | Browser: the signed session. Native app: mark                                      | 10 minutes               |
| Access token of a provider                       | Mark, if it lasts up to two hours. A longer one is refreshed up to two hours early | When the token expires   |
| Which request refreshes the tokens of a provider | Mark instead of a row in `ploy_tokens`                                             | 15 seconds               |

- **What it costs:** an idle session can last up to an hour longer, or up to two if its idle time is not a number of full hours. The longest lifetime stays exact in a browser; in a native app it can be up to two hours longer. `createdAt` and `updatedAt` of a user are full hours, and lists have no order within the hour.
- **Without Redis,** emailed codes and the renewal of native sessions answer 503 for such a project, and nothing is used up. Other sign-ins go on.
- Apple reports when somebody withdraws their consent. If they signed in again within the same hour, a late report still ends that session, because Ploy cannot tell which was first.
- Whether a session was extended can still tell in which part of an hour it was used, if the update interval or the longest lifetime is not a number of full hours.
- What was written while the other setting applied is understood both ways, so nobody is signed out by a change.

### Web and product analytics

Both store the time of each visit, so they cannot be on together with request logs off (`analytics-request-logs.ts`):

- Turning one on is refused with 409 and a text that says why. Its other settings can still be saved.
- Turning request logs off while one is on is refused with 409 as well, unless `turnOffAnalytics` confirms it. Then both go off in the same transaction. They stay off if request logs are turned on again later.
- The setting and the analytics are changed under the same locks, so the two are never on together, whoever is first. A visit that is being stored at that moment is stored before the change, or not at all.
- Both stores check the setting themselves, whatever the analytics' own settings say. Product events are refused before the rate limit, because its Redis key tells the minute.

### What the API shows

Answers about requests carry `requestLogs`. With `off`:

- **Sums and charts** of requests, errors, bandwidth and CPU time add `request_counter_hourly` to the hourly analytics (`readAnalyticsHours`). A request is in only one of the two, so this is right for every project, also after the setting was changed or could not be read.
- **What the counters do not know is `null`, never 0**: visitors, pageviews, response times, and the failure causes `cpuLimit`, `memoryLimit` and `timeout`. The counters only know that one of the two limits was reached (`causes.limit`). A client that left is no failure there.
- **Status codes** are known by their class, such as `2xx`.
- **Lists of single requests, paths and origins are empty**, and `total` is `null`. They stay lists, so that an older CLI does not fail. This includes what was stored before the change and is not deleted yet.
- **Reports of web and product analytics** answer 409 with the reason. Their settings, keys and deletions still work.
- **An organization** adds up all its projects. `projectsWithoutRequestLogs` names those that visitors, response times, paths and origins leave out. `requestLogs` is `off` only if it is off for all of them.
- **MCP tools and the agent** get the same numbers and a sentence that says so. `ploy api logs --type request` prints it to stderr.

A project that changed back to `full` shows the visitors and response times of the time since then only.

The dashboard says "Off for this project" wherever something is not known, and shows a zero only if it was counted. `RequestLogsOffNotice` explains it on a page of the project, and `ProjectsWithLogsOffNotice` names the projects that numbers of an organization leave out. A project that turned its logs on again also lists the failure causes `limit` and `unknown`, as long as such requests are in the period.

The other pages carry a note with what is missing there (`request-logs-off-notes.tsx`): logs, deployments, queues, workflows, crons, email, Ploy Auth and error alerts. On a page of an organization, the note names the projects. Web and product analytics show only the note, and the switch for abusive IP addresses is off and cannot be used, while the stored choice stays for the day the logs are turned on again.

## Deleting what is stored

Turning request logs off writes a row to `project_request_logs_cleanup` in the same transaction. The worker job `request-logs-cleanup` (`apps/worker/src/request-logs-cleanup/steps.ts`) works it off. It starts two minutes after the change (`REQUEST_LOGS_SETTLE_SECONDS`), when every service follows the new setting.

| Step                                                                                     | What it does                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing`                                                                                | Waits until everything from before the change is stored, billed and added to the charts. It looks again every minute                                                          |
| `dead-letters`                                                                           | Deletes requests and console lines of the project that could not be stored. They were never billed                                                                            |
| `request-logs`                                                                           | Deletes `request_log` and `request_log_correlation`                                                                                                                           |
| `called-projects`                                                                        | Requests the project sent to others through a service binding: removes the caller, address, browser, origin, trace and visitor hash, as for a call after the change           |
| `diagnostics`                                                                            | Deletes `request_diagnostic` and `request_diagnostic_event`                                                                                                                   |
| `console-lines`                                                                          | `live_log` stays, with a random id, the full hour, and without URL, trace, browser, run and request ids                                                                       |
| `hourly-sums`                                                                            | `project_analytics_hourly` stays, with a random id and the full hour as its times                                                                                             |
| `visitors`                                                                               | Deletes `analytics_visitor`                                                                                                                                                   |
| `paths`                                                                                  | Deletes `analytics_breakdown`                                                                                                                                                 |
| `analytics`                                                                              | Deletes the visits, events, people, aliases and links of web and product analytics. Their settings, the monthly number of events and the record of deletions by a member stay |
| `issues`                                                                                 | `project_error_issue` stays, with a random id, the full hour, and without path and trace                                                                                      |
| `alerts`                                                                                 | The times of `project_error_alert` and its channels become the full hour. Waits for an email that is being sent                                                               |
| `waiting-messages`, `ended-messages`, `runs`, `email`                                    | Write down the ids of the queue messages, workflow and cron runs, timers and emails from before the change, in `project_request_logs_cleanup_row`                             |
| `reply-addresses`                                                                        | `email_reply_relay` stays, with a random id and the full hour                                                                                                                 |
| `queue-messages`, `workflow-runs`, `cron-runs`, `timers`, `received-email`, `sent-email` | Clean the rows that were written down, see [below](#queue-messages-runs-timers-and-email)                                                                                     |

- It works in batches of 2,000 rows, each its own transaction, with a pause in between and a new project every five seconds. The step is saved after each batch. Every step can be repeated, so it does not matter where a worker stops.
- **Old console lines get negative numbers** in `live_log.sequence`, from the newest to the oldest (`live_log_sequence.first`). So they keep their order, stand before those that came after the change, and no error alert is sent for them again.
- If request logs are turned on again before it is finished, it goes on, but leaves everything that came later (`before`). Web and product analytics can only be turned on once it is finished.
- `cleanup` in the answer of the setting says how far it is. The dashboard and the CLI show it. Owners and admins can start it over while request logs are off, with `POST /projects/{id}/request-log-setting/restart-cleanup`, `ploy api project request-logs restart-cleanup` or **Delete again**. That is needed after a backup was restored.

### Queue messages, runs, timers and email

These rows stay. They get a random id, also where another row names them, the full hour in every column, and lose their trace. An id is what the services and the app know a row by, so it is replaced only when nobody needs it any more:

| Row                                         | When it is cleaned                                                                                                                                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue message with its deliveries           | when it was delivered or given up                                                                                                                                                                                                                     |
| Workflow run with its steps                 | about three hours after it ended (its end may be stored as the full hour), because the app may ask for the result, and a cancelled run may go on in the background. A run that is held until somebody cancels it: three hours after its last dispatch |
| Cron run                                    | when it ended                                                                                                                                                                                                                                         |
| Timer                                       | at once. Its id is chosen by the app and stays, and the broker rounds the due time when it fires                                                                                                                                                      |
| Received email with its notices and answers | about two hours after it was delivered or given up, because the app may still answer it, and when no notice about it waits                                                                                                                            |
| Sent email                                  | an hour after it was sent, because of the first events of the provider. A block that a bounce or complaint about it caused gets the full hour as well                                                                                                 |

- **Work that is still going on does not hold up the deletion.** The rows stay in `project_request_logs_cleanup_row`, `waiting_work` is set, and the job looks again every hour until none is left. So an id is replaced at most about an hour after the time in the table, also when a worker stops in between: the row is removed there only in the transaction that cleans it.
- This goes on if request logs are turned on again, but only for the rows that were written down.
- What waiting work does not need is removed right away: the trace of a run, and `created_at` of a message, a timer and a run that has started.
- A row is looked at once more when it is locked, so an email that a member tries again at that moment is left alone.
- **What it costs:** links to such a message, run or email stop working, and an app cannot look up a run from before the change by its id once it was replaced.

It cannot delete:

- **Calls to a public address of another project.** Nothing in the row says who called. They go when the retention of that project ends.
- **Origins in the charts of a called project whose request logs are gone already.** They go with the retention of that project's charts.
- **Diagnostics that no project could be found for.** They are deleted after 24 hours.
- **Queue messages, workflow runs and timers of a time when Ploy did not store the project.** Their `source_project_id` is empty.
- **Runs of a deleted cron from a time when the project had another address.** Only the address in the run tells whose it was.
- **The output of our own services and database backups.** They run out by themselves.

To see what is open:

```sql
select project_id, step, rows, run_after, last_error from project_request_logs_cleanup
where completed_at is null order by started_at;

-- Work from before the change that is still going on.
select project_id, kind, count(*) from project_request_logs_cleanup_row
group by project_id, kind order by project_id, kind;
```

## The search test

`vitest/request-logs/search.e2e.ts` runs the real services, sends the same traffic to a project that is off and to one with `full`, and then searches every table, every Redis key and the output of every service. It takes the tables from the database, so a new one is included. At the end it turns the request logs of the second project off, waits for the deletion, and searches again.

- **If it fails with "leaves no exact time of it" or "leaves nothing about its caller"**, something new stores the time or the caller of a request. Store the full hour instead (`fullHour()`, `storedTimeSql()`) and a random id. Add the place to `EXACT_TIMES_ALLOWED` only if the work needs the exact time, and then name it in this document and in `REQUEST_LOGS_OFF_SECTIONS`.
- **If it fails with "costs the same"**, a project that is off pays more or less than one with `full`.
- **If it fails with "is found in none of the places that are cleaned"**, a new place is stored with `full` and not cleaned. Add it to a step.
- It looks at the end, so it does not see what is stored for a moment only. Email, passkeys, sign-in with a provider, the cache of Next.js, sandboxes and vector databases are not part of its traffic.

Run it with `E2E_TEST=true WORKERD_BIN=<path> pnpm vitest run -c vitest/vitest.e2e.config.mts vitest/request-logs/search.e2e.ts`. `infra/install-workerd.sh` installs the runtime; without `WORKERD_BIN`, the request over the CPU limit is left out.

## Not covered yet

- What was stored before the change about [usage](#usage-of-databases-queues-and-workflows) and [AI](#ai), in [caches and state](#cache-and-state) and by [Ploy Auth](#ploy-auth) keeps its exact times and ids. `NOT_CLEANED` in the search test lists the tables.
- Database backups keep deleted data for as long as the backups are kept.
