# Next.js App with Ploy Auth

A Next.js application created with [Ploy](https://meetploy.com), with sign-in handled by [Ploy Auth](https://docs.meetploy.com/auth).

- `ploy.yaml` enables auth with `auth: { binding: AUTH_DB }`.
- `app/page.tsx` reads the user with `currentUser()` and links to the hosted sign-in page.
- `app/account/page.tsx` requires a user with `protect()`.

Turn on passkeys or Google, Apple, and GitHub sign-in in the Ploy dashboard under **Auth**. For ready-made React forms and an account widget, add [`@meetploy/auth-react`](https://docs.meetploy.com/auth/components).

## Getting Started

```bash
pnpm install
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.
