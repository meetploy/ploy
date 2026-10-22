# Ploy Auth with React and Vite

A single-page React app on Ploy with sign-in, sign-up, an account page and a protected worker route, using `@meetploy/auth-react`.

- `src/main.tsx` wraps the app in `AuthProvider` with a custom primary color.
- `src/App.tsx` shows `SignInForm`/`SignUpForm` when signed out and `UserButton`/`UserProfile` when signed in.
- `worker/index.ts` serves `/api/profile`, verifying the `ploy_session` cookie with `env.PLOY_AUTH`.
- `ploy.yaml` enables auth and routes `/_ploy/*` to the worker first so the auth endpoints and hosted pages are reachable.

```bash
pnpm install
pnpm dev
```

Turn on passkeys or Google, Apple, and GitHub in the Ploy dashboard after deploying; the components pick them up automatically. Locally, set `PLOY_AUTH_GITHUB_CLIENT_ID` and `PLOY_AUTH_GITHUB_CLIENT_SECRET` (and the Google or Apple equivalents) in `.env`.
