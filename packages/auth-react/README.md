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

Provider API tokens are not exposed by these browser components. Configure [additional OAuth scopes](https://docs.meetploy.com/auth/social#request-additional-scopes) in the dashboard, then use `getProviderToken` from `@meetploy/nextjs/auth` or `env.PLOY_AUTH.getProviderToken(sessionToken, provider)` in server code. Never return the token to the browser.

Documentation: [components and theming](https://docs.meetploy.com/auth/components).
