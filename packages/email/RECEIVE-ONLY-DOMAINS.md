# Receive-only domains

A domain added through `POST /orgs/{orgId}/email/receive-only-domains` can
receive email but never send it. Adding one is off by default, because every
service that handles email has to know about these domains first.

## The registration gate

`EMAIL_RECEIVE_ONLY_ORGANIZATIONS` on the API is a comma-separated list of
organization ids that may add receive-only domains.

- Unset, empty, or any value that does not contain the organization's exact id
  keeps it closed. `true`, `1` and `*` do not open it for anyone.
- A refused request gets 403 `access_not_approved` before anything is stored or
  the email provider is called. It never adds a sending domain instead.
- The organization still needs approved email access, and the caller the same
  role as for any other email domain.
- It only controls adding. Ordinary domains do not depend on it, and existing
  receive-only domains keep receiving and stay unable to send.

## Turning it on

1. Apply the migrations and check that `email_domain.receive_only_status` and
   the validated constraint `email_domain_receive_only_check` exist.
2. Replace every API, internal, worker and builder instance with a version that
   knows receive-only domains, and let the old ones finish their work. Have the
   matching dashboard live.
3. Set the variable on the API to the intended organization ids and wait until
   every API instance runs with it.
4. Add one domain and check that the response has `receiveOnly: true`.

## Turning it off

Remove the variable and restart the API. Until every instance has restarted,
one that still has the old value can accept a new domain.

This does not undo domains that were already added. While any exist, do not go
back to services that predate them: those still refuse to send, but they also
stop recording the domains' email. Keep the column and the constraint. Removing
a domain and adding it through the ordinary route makes it a sending domain.
