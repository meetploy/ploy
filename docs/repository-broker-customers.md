# Repository access for a service project's own customers

`docs/repository-broker.md` describes consent by **Ploy users**. This page describes the second kind of principal: a customer of a service project, for example somebody with a Ploy Auth account of that project, who has no Ploy account. Both kinds share the broker, grants, leases, publication and cleanup. Ploy users' consent, their tokens and the platform's own GitHub App do not change.

The feature is off unless the API is configured with a separate GitHub App for the project. A complete local test is not proof against real GitHub; run the private-fixture checklist in `docs/repository-broker.md` before enabling a project.

## Who proves what

| Fact                                               | Proof                                                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The project                                        | The broker's service secret                                                                                                                      |
| The customer                                       | The service. It verified its own session and sends issuer, subject and the verified email address                                                |
| The person at the browser belongs to that customer | They name the account's address, which the page only hints at, and the first browser to do so claims the one-use link                            |
| The customer agrees, not only the browser at Ploy  | The service. On its own page it checks who is signed in in that browser and sends that account; the grant has no effect before                   |
| The GitHub user                                    | GitHub: user authorization of the project's App with one-use `state` and PKCE (S256), both bound to the claiming browser                         |
| Installation and repository                        | GitHub: `GET /user/installations` and `GET /user/installations/{id}/repositories` with that user's token, asked again when the form is submitted |

`installation_id`, `setup_action` and every other callback parameter except `state` and `code` are ignored. A grant binds broker and version, App, customer issuer and subject, tenant, installation, GitHub user, repository, permissions and expiry.

## Flow

1. The service checks `POST /{brokerId}/customer-access {issuer,confirmUrl}` → `{available}`. False without a complete App, and for a service that names no confirmation page or another one than configured. Ploy only compares the address.
2. `POST /{brokerId}/customer-consents {tenantId,identity:{issuer,subject},account:{email,emailVerified:true},confirmUrl,permissions,ttlSeconds,consentTtlSeconds?}` → `{consentId,consentUrl,expiresAt}`. The URL has the same shape as for Ploy users.
3. The customer opens the link and enters the address of their account. The page hints at the address with two letters and says, before the address and again above the approve button, which account gets access and that only its owner should continue. The link is dead after five wrong addresses (the page says so; the customer can start a new one at once), after a browser claimed it, and at its expiry. The browser gets a `__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax` cookie.
4. Ploy redirects to `https://github.com/login/oauth/authorize`. GitHub returns to the fixed `/repository-broker/customer/callback`, which redirects only to the consent page.
5. The page shows the account and the GitHub user and lists what GitHub returned. Publishing lists only repositories the user can write to. If one is missing, a link installs the App or extends it in a new tab; reloading asks GitHub again.
6. The GitHub user token, the address and the PKCE verifier are stored encrypted (`encryptedText`).
7. Approving creates a **pending** grant and redirects to the configured `confirmUrl` with `?code={consentId}.{secret}`. A pending grant gives nothing: it is not listed, authorizes nothing, mints no token and leaves the customer's older grant for the repository alone. Only a hash of the secret is stored.
8. The service's page asks `POST /{brokerId}/customer-consents/confirmation {code}` → `{account:{issuer,subject,email},repository,permissions,expiresAt}` for what it has to name. This uses nothing up.
9. When the customer confirms there, `POST /{brokerId}/customer-consents/confirm {identity,code}` with the account that is signed in in that browser activates the grant and supersedes the older one. The account must be the one that started, and the code works once.
10. The code ends after ten minutes, and never after the link. The cleanup worker then revokes the grant. It also ends the GitHub user token at GitHub (`DELETE /applications/{client_id}/token`) as soon as the consent is approved or expired, and tries again until GitHub confirms or the token has run out. The App's installation and the user's authorization of the App stay until the user removes them on GitHub; without a grant nobody can use them.
11. `POST /{brokerId}/customer-consents/status {tenantId,identity,consentId}` → `pending` (also while waiting for the confirmation), `active` with the selection, or `revoked`.
12. `/grants/*`, `/leases*`, `/commands/status` and `/pull-requests` work as for Ploy users with the customer's identity.

For every credential Ploy mints a token with the project's App for one repository and the minimum permissions, refuses one unless GitHub reports exactly these permissions (plus metadata read) and exactly this repository, and then asks GitHub with that token whether the repository is still the same and whether the connecting GitHub user still has access (write access for a command). A no ends the grant. If any step fails, the token is revoked and not returned.

GitHub's signed webhooks end grants earlier: `github_app_authorization` (revoked), `installation` (deleted), `installation_repositories` (removed). They can only end access.

## Configuration

On the API, next to `REPOSITORY_BROKER_ENABLED=true` and an enabled broker for the project:

`REPOSITORY_BROKER_CUSTOMER_APPS` is a JSON list, without secrets:

```json
[
  {
    "projectId": "PROJECT",
    "name": "Suneiro Cloud",
    "issuer": "https://accounts.example.com",
    "confirmUrl": "https://accounts.example.com/repositories/confirm",
    "appId": "123456",
    "slug": "suneiro-cloud",
    "clientId": "Iv23...",
    "privateKeyEnv": "REPOSITORY_BROKER_APP_SUNEIRO_CLOUD_PRIVATE_KEY",
    "clientSecretEnv": "REPOSITORY_BROKER_APP_SUNEIRO_CLOUD_CLIENT_SECRET",
    "webhookSecretEnv": "REPOSITORY_BROKER_APP_SUNEIRO_CLOUD_WEBHOOK_SECRET"
  }
]
```

- `issuer` is the HTTPS origin the service uses in `identity.issuer`. It must not be the Ploy API origin.
- `confirmUrl` is the service's confirmation page, on the `issuer` origin and without query or fragment. Browsers are sent only there. Without it the feature is off.
- The three `*Env` fields name API environment variables. Only names starting with `REPOSITORY_BROKER_APP_` are accepted, so an entry cannot point at a platform secret.
- Invalid JSON, two entries for a project, a missing secret, or the platform's own App (`GITHUB_APP_ID`, `GITHUB_APP_NAME`) turn the feature off. The API logs the reason when a service asks for availability.
- Changing `appId` or `issuer` ends the use of existing grants. Rotating a secret does not.

## The GitHub App

One App per project. Never reuse the platform's App: it asks for much more.

```json
{
  "name": "Suneiro Cloud",
  "url": "https://suneiro.com",
  "description": "Lets your Suneiro Cloud tasks read the repositories you choose, push their own branches and open pull requests.",
  "public": true,
  "callback_urls": [
    "https://api.meetploy.com/repository-broker/customer/callback"
  ],
  "request_oauth_on_install": false,
  "setup_on_update": false,
  "hook_attributes": {
    "url": "https://api.meetploy.com/repository-broker/customer/webhook/PROJECT",
    "active": true
  },
  "default_permissions": {
    "contents": "write",
    "pull_requests": "write",
    "metadata": "read"
  },
  "default_events": []
}
```

Create it by hand (GitHub's manifest flow needs a receiving page that Ploy does not have):

1. GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**. For an organization, start from the organization's settings.
2. **GitHub App name** `Suneiro Cloud`, **Homepage URL** `https://suneiro.com`.
3. **Identifying and authorizing users**: Callback URL as above. Keep **Expire user authorization tokens** on (a token without expiry is refused). Leave **Request user authorization (OAuth) during installation** and **Enable Device Flow** off.
4. **Post installation**: leave the Setup URL empty and **Redirect on update** off.
5. **Webhook**: Active on, the webhook URL above, and a new random secret of at least 32 bytes. Keep SSL verification on.
6. **Repository permissions**: Contents _Read and write_, Pull requests _Read and write_, Metadata _Read-only_. Everything else, including all organization and account permissions, _No access_.
7. **Subscribe to events**: none. GitHub sends the three events above to every App.
8. **Where can this GitHub App be installed?** _Any account_. Then **Create GitHub App**.
9. On the App's page note the App ID, the Client ID and the slug in the public link (`https://github.com/apps/SLUG`).
10. **Generate a new client secret** and **Generate a private key**. Store both and the webhook secret in the API's secret store under the names used above, then delete the downloaded key file.

A push that changes `.github/workflows` needs GitHub's _Workflows_ permission, which this App deliberately lacks; GitHub refuses it.
