# Lifting blocked addresses

An address is blocked in two places: Ploy's `email_suppression` table and the
account-level suppression list of Amazon SES. A lift clears both.

## Order

1. Check the block, its waiting time and the daily limit.
2. Remove the address from the SES list. An address that is not on it is fine.
3. In one transaction: check again under a lock, delete the row and write the
   `email_suppression_lift` entry.

If step 2 fails, nothing changes. If step 3 fails, the row still blocks and a
second try works. Both answer `lift_failed`. Logs carry the error's name and
code, never the address.

## Late events

An event is late if its message was created before the latest lift of the same
kind of block (`email_message.created_at <= email_suppression_lift.created_at`,
both database times). It updates the message, but writes no block and does not
count as another bounce. SES may have listed the address again by itself; that
entry is removed if it names this very message.

When SES refuses a message from its own list (`OnAccountSuppressionList`), the
mailbox was not tried. The address is blocked with `provider_refused`, which
does not count as another bounce either.

## Counting

`email_suppression_lift` holds the bounces of an address across organizations.
Its references to the organization, project and user are cleared when those are
deleted, so the count stays. A lift by a Ploy admin does not reset it.

## Admin routes

`POST /admin/email/blocked/search` shows every block and lift of an address.
`POST /admin/email/blocked/lift` lifts one, whatever its reason;
`organizationId: null` means the platform-wide block.

## Permissions

The role in `EMAIL_AWS_ROLE_ARN` needs both actions, in the region of
`EMAIL_AWS_REGION` (default `us-east-1`):

```json
{
  "Effect": "Allow",
  "Action": ["ses:GetSuppressedDestination", "ses:DeleteSuppressedDestination"],
  "Resource": "*",
  "Condition": {
    "StringEquals": { "aws:RequestedRegion": "us-east-1" }
  }
}
```

The account-level list has no resource of its own, hence `"Resource": "*"`.
Without these permissions every lift with SES as the provider answers
`lift_failed` and changes nothing.
