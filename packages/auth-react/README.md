# @meetploy/auth-react

React components and hooks for [Ploy Auth](https://docs.meetploy.com/auth): email and password, passkeys, and Google, Apple, and GitHub sign-in for apps deployed on Ploy.

```bash
pnpm add @meetploy/auth-react
```

```tsx
import {
  AuthProvider,
  SignedIn,
  SignedOut,
  SignInForm,
  UserButton,
} from "@meetploy/auth-react";

export function App() {
  return (
    <AuthProvider>
      <SignedOut>
        <SignInForm redirectTo="/dashboard" />
      </SignedOut>
      <SignedIn>
        <UserButton afterSignOutUrl="/" />
      </SignedIn>
    </AuthProvider>
  );
}
```

Enable auth with `auth: { binding: AUTH_DB }` in `ploy.yaml` and choose sign-in methods in the Ploy dashboard. The components show whatever the project has enabled.

Sessions use an `HttpOnly` cookie. `AuthProvider` checks `/me` on mount, not on a background timer. Browser `/me` requests renew due sliding sessions; server binding calls only extend their database expiry. Server-only Next.js apps should use the [auth middleware](https://docs.meetploy.com/auth/nextjs#protect-routes-with-middleware) to forward renewed cookies. See [session lifetimes and revocation](https://docs.meetploy.com/auth/sessions), including the 400-day signing-token ceiling and optional cookie-cache delay.

Provider API tokens are not exposed by these browser components. Configure [additional OAuth scopes](https://docs.meetploy.com/auth/social#request-additional-scopes) in the dashboard, then use `getProviderToken` from `@meetploy/nextjs/auth` or `env.PLOY_AUTH.getProviderToken(sessionToken, provider)` in server code. Never return the token to the browser.

For auth hosted on a sibling domain, configure [shared sessions](https://docs.meetploy.com/auth/subdomains), then pass `apiUrl="https://auth.example.com/_ploy/auth"` to `AuthProvider`. Requests include credentials; both origins must use the same scheme and port and fall under the configured domain. All sibling hosts must be trusted. Changing the shared domain requires a [passkey migration](https://docs.meetploy.com/auth/passkeys#domains).

Documentation: [components and theming](https://docs.meetploy.com/auth/components).
