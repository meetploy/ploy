# Forward reply relay

Workers opt in with `message.forward(to, headers, { relayReplies: true })`.
The forwarded message uses a private receiving-domain address for both From
and Reply-To. The original recipient is removed from To and Cc, so Reply All
cannot bypass the relay. Replies from the exact forward target are sent on to
the original sender from the original receiving address.

With `subjectTag`, the forward's Subject starts with `[Name <address>]` of the
relay recipient. `relayReply` decodes the reply's Subject and removes the tag
for that address, whatever display name it carries, before relaying.

## Receiving infrastructure

The existing SES receipt rule must have scanning enabled. The trusted SNS
notification must include the SES SPF and DMARC verdicts. Missing verdicts
fail closed; `replyRelayRefusal` emits a warning. DKIM PASS alone is not enough:
it does not establish alignment with the From domain. The relay accepts DMARC
PASS or SPF PASS with an envelope domain exactly matching the From domain.
A DKIM-only message without a passing DMARC verdict is therefore refused.

Never infer authentication from headers inside the raw email: the replier can
supply those headers. Authentication is checked against the verified receipt
notification before an inbound row becomes eligible for delivery.

The existing receiving MX and receipt rule already cover the relay addresses;
no per-relay DNS records are needed. The shared receive-only inbox domain is
excluded. Relay-shaped addresses are reserved even when no live relay exists,
so unknown or expired tokens never fall through to customer workers.

## Authorization and delivery

Both receipt and queued delivery re-resolve the original receiving address.
Its route must still belong to the relay's project and organization. Project
transfers, disabled receiving domains, removed or reassigned routes, suspended
sending access, recipient suppression and quotas revoke sending as appropriate.

Post-send writes to `email_message` and the relay's thread/expiry state log
errors without reporting the accepted email as a failed send. This avoids
resends specifically caused by those bookkeeping failures. Delivery remains
at least once: a process crash or lost provider acknowledgement can still
produce a duplicate, as with other outbound email.

Relays expire 30 days after creation or their last relayed reply. Retention
cleanup deletes expired rows in indexed batches. The original MIME body is
kept, including any signature or quoted addresses: this is header identity
rewriting, not body anonymization.
