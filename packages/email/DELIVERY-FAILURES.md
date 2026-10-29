# Delivery-failure notifications

The `email-delivery-notifications` worker job processes a durable outbox. Its
kill switch is registered with the existing worker process toggles. Provider
calls use AWS SES `SendBounce`, not a custom SMTP server or a normal auto-reply.

## Sender reports

- A known verified receiving domain with no matching route queues `5.1.1`.
- Terminal delivery failure, including a permanent forwarded-message bounce,
  queues `5.3.0`. Ordinary handler failures retain the existing retry schedule.
- Reports reference the SES receiving message ID and failed recipient. SES
  selects the original envelope sender; no worker-supplied To/From/Reply-To is
  used to choose the destination. Diagnostic text is fixed and contains no
  original message content or private worker error.
- SPF, DMARC, spam and virus verdicts must explicitly pass. The complete SES
  header block must be present and must not indicate automated, list or DSN
  traffic. Empty return paths and mailer-daemon/postmaster senders are excluded.
  Historical rows default to ineligible. Explicit `setReject()` decisions and
  disabled/unverified/unknown receivers remain silent.
- Dispatch rechecks current ownership, receiver state, suppression and age.
  SES only permits a report for a received message within 24 hours.
- A fail-closed Redis slot limits dispatch across pods to at most one request
  per 1.1 seconds. Additional sender budgets allow at most 10 reports per
  authenticated envelope address per UTC hour and 1,000 per organization/day.
- Notifications have a separate 500-recipient daily budget per project (or
  organization when no project exists), plus a separate per-recipient limit.
  They do not consume the application's normal sending allowance.

## Owner alerts

The first delivery error queues a generic operational alert for current,
verified organization owners/admins, at most one per project per UTC hour.
The email contains only a dashboard link, never inbound content, sender
addresses or internal errors. `UI_URL` controls the dashboard origin; the
hosted default is `https://meetploy.com`. An organization's paused sending
access does not hide an operational alert from its administrators.

## At-most-once dispatch and crash behavior

Receipt/failure transitions and outbox inserts are transactional. Unique
outbox keys deduplicate SNS redelivery and repeated failure events. Forwarded
outbound messages are persisted before calling SES and tagged for correlation,
including feedback that arrives before the API response. Delivery feedback
cannot overwrite permanent failure state.

SES `SendBounce` has no idempotency token. Claiming a notice changes it from
`pending` to `sending` before the provider call. SDK retries are disabled for
these calls. Only a definitive, single-attempt AWS throttle response is retried
(maximum five attempts); ambiguous network outcomes are terminal. A crash
between claim and acknowledgement leaves an uncertain `sending` row which is
never reclaimed automatically. This deliberately favors a missing report over
duplicate bounces. The operator can inspect the outbox, but must not blindly
retry uncertain outcomes.

## Configuration and permissions

Native reports use `mailer-daemon@${EMAIL_PLATFORM_DOMAIN}`
(`mailer-daemon@ploy.email` on hosted Ploy), using the existing platform-domain
setting. It must be a verified SES identity.
The runtime role needs this permission in addition to its existing v2 sending
permissions; `ses:SendEmail` does not imply `ses:SendBounce`:

```json
{
  "Effect": "Allow",
  "Action": "ses:SendBounce",
  "Resource": "*",
  "Condition": {
    "StringEquals": {
      "ses:FromAddress": "mailer-daemon@ploy.email"
    }
  }
}
```

Match the condition to the configured bounce sender. Do not restrict the role
to SES API version 2: native `SendBounce` uses the SES v1 API. Sandbox recipient
restrictions are not bypassed or assumed to be bypassed. SMTP providers do not
implement native sender reports; the log provider simulates them locally.

The migration adds nullable linkage/authentication metadata without backfilling
history. `email_message.inbound_id` is a logical history reference, not a
foreign key. This avoids a large-table validation/index build and expensive
retention-time `SET NULL` scans. The new outbox has its own inbound lookup
index, allowing its small rows to cascade with inbound retention.
