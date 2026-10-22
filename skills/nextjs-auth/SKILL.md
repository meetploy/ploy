---
name: nextjs-auth
description: Add authentication to Next.js apps with Ploy Auth
---

# Ploy Next.js Authentication

You are an expert at adding authentication to Next.js applications deployed on Ploy. When the user asks you to add authentication, user login, sign up, or protected routes, follow these instructions.

## Prerequisites

This skill assumes you have a Next.js application. If not, use the `nextjs-app` skill first.

## Configuration

### ploy.yaml

Add auth configuration to enable Ploy Auth:

```yaml
kind: dynamic
build: pnpm build
out: .next/standalone
auth:
  binding: AUTH_DB
```

The `binding` specifies which D1 database to use for storing users. Ploy automatically creates the necessary tables.

### Install Dependencies

```bash
pnpm add @meetploy/auth-react
```

## Project Structure

After adding auth, your project should include:

```
my-nextjs-app/
├── app/
│   ├── layout.tsx          # Add AuthProvider here
│   ├── page.tsx
│   ├── login/
│   │   └── page.tsx        # Sign in page
│   ├── signup/
│   │   └── page.tsx        # Sign up page
│   ├── dashboard/
│   │   └── page.tsx        # Protected page
│   └── api/
│       └── protected/
│           └── route.ts    # Protected API route
├── ploy.yaml               # Add auth binding
└── package.json
```

## Implementation

### app/layout.tsx

Wrap your app with AuthProvider:

```tsx
"use client";

import { AuthProvider } from "@meetploy/auth-react";
import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
```

### app/login/page.tsx

Create a sign in page:

```tsx
"use client";

import { SignInForm } from "@meetploy/auth-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export default function LoginPage() {
  const router = useRouter();

  return (
    <div style={{ maxWidth: "400px", margin: "2rem auto", padding: "1rem" }}>
      <h1>Sign In</h1>
      <SignInForm
        onSuccess={() => router.push("/dashboard")}
        onSignUpClick={() => router.push("/signup")}
      />
      <p style={{ marginTop: "1rem", textAlign: "center" }}>
        Don't have an account? <Link href="/signup">Sign up</Link>
      </p>
    </div>
  );
}
```

### app/signup/page.tsx

Create a sign up page:

```tsx
"use client";

import { SignUpForm } from "@meetploy/auth-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export default function SignupPage() {
  const router = useRouter();

  return (
    <div style={{ maxWidth: "400px", margin: "2rem auto", padding: "1rem" }}>
      <h1>Create Account</h1>
      <SignUpForm
        onSuccess={() => router.push("/dashboard")}
        onSignInClick={() => router.push("/login")}
        fields={["name"]}  // Optional: collect additional fields
      />
      <p style={{ marginTop: "1rem", textAlign: "center" }}>
        Already have an account? <Link href="/login">Sign in</Link>
      </p>
    </div>
  );
}
```

### app/dashboard/page.tsx

Create a protected page:

```tsx
"use client";

import { useAuth } from "@meetploy/auth-react";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

export default function DashboardPage() {
  const { user, isLoading, signOut } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!isLoading && !user) {
      router.push("/login");
    }
  }, [user, isLoading, router]);

  if (isLoading) {
    return <div>Loading...</div>;
  }

  if (!user) {
    return null;
  }

  return (
    <main style={{ padding: "2rem" }}>
      <h1>Dashboard</h1>
      <p>Welcome, {user.email}!</p>
      {user.metadata?.name && <p>Name: {String(user.metadata.name)}</p>}
      <button onClick={signOut}>Sign Out</button>
    </main>
  );
}
```

## Protected API Routes

### app/api/protected/route.ts

Create a protected API endpoint:

```typescript
import { getPloyContext } from "@meetploy/nextjs";

export const dynamic = "force-dynamic";

function getTokenFromCookies(request: Request): string | null {
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;

  const cookies = cookieHeader.split(";").map((c) => c.trim());
  const tokenCookie = cookies.find((c) => c.startsWith("ploy_session="));
  if (!tokenCookie) return null;

  return tokenCookie.split("=")[1] || null;
}

export async function GET(request: Request) {
  // Get token from cookie or Authorization header
  let token = getTokenFromCookies(request);

  if (!token) {
    const authHeader = request.headers.get("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      token = authHeader.replace("Bearer ", "");
    }
  }

  if (!token) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { env } = getPloyContext();
    const user = await env.PLOY_AUTH.getUser(token);

    if (!user) {
      return Response.json({ error: "Invalid token" }, { status: 401 });
    }

    return Response.json({
      message: "Protected data",
      user: { id: user.id, email: user.email },
    });
  } catch (error) {
    return Response.json({ error: "Auth failed" }, { status: 401 });
  }
}
```

### Calling Protected APIs from Client

```tsx
const fetchProtectedData = async () => {
  const response = await fetch("/api/protected", {
    credentials: "include",
  });

  if (!response.ok) {
    throw new Error("Unauthorized");
  }

  return response.json();
};
```

## Auth Components

### SignInForm Props

```typescript
interface SignInFormProps {
  onSuccess?: (user: PloyUser) => void;
  onError?: (error: Error) => void;
  redirectTo?: string;
  className?: string;
  onSignUpClick?: () => void;
  theme?: "auto" | "light" | "dark";
}
```

### SignUpForm Props

```typescript
interface SignUpFormProps {
  onSuccess?: (user: PloyUser) => void;
  onError?: (error: Error) => void;
  redirectTo?: string;
  className?: string;
  fields?: string[];  // Additional fields like "name"
  onSignInClick?: () => void;
  theme?: "auto" | "light" | "dark";
}
```

### useAuth Hook

```typescript
const {
  user,           // Current user or null
  isLoading,      // True while checking auth state
  isAuthenticated, // True if user is logged in
  signUp,         // (email, password, metadata?) => Promise<PloyUser>
  signIn,         // (email, password) => Promise<PloyUser>
  signOut,        // () => Promise<void>
} = useAuth();
```

### PloyUser Type

```typescript
interface PloyUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  metadata: Record<string, unknown> | null;
}
```

## Auth Endpoints

Ploy Auth exposes these endpoints at `/_ploy/auth/*`:

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/config` | GET | Enabled sign-in methods |
| `/signup` | POST | Create new account |
| `/signin` | POST | Sign in with email/password |
| `/oauth/{google,apple,github}?redirectTo=/path` | GET | Start social sign-in (browser navigation) |
| `/passkey/login/options`, `/passkey/login/verify` | POST | Passkey sign-in |
| `/passkey/register/options`, `/passkey/register/verify` | POST | Passkey sign-up, or add a passkey when signed in |
| `/signout` | POST | Revoke session |
| `/me` | GET | Get current user |

Sign-in methods (password, passkeys, Google, Apple, GitHub) are toggled per project in the dashboard under **Auth**. `SignInForm` and `SignUpForm` render whatever is enabled; `useAuth()` also exposes `signInWithProvider`, `signInWithPasskey`, `signUpWithPasskey`, and `addPasskey`.

## Manual Auth (Without Components)

### Sign Up

```typescript
const response = await fetch("/_ploy/auth/signup", {
  method: "POST",
  credentials: "include",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "user@example.com",
    password: "securepassword123",
    metadata: { name: "John Doe" },
  }),
});

const { user } = await response.json();
```

### Sign In

```typescript
const response = await fetch("/_ploy/auth/signin", {
  method: "POST",
  credentials: "include",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "user@example.com",
    password: "securepassword123",
  }),
});

const { user } = await response.json();
```

### Get Current User

```typescript
const response = await fetch("/_ploy/auth/me", {
  credentials: "include",
});

const { user } = await response.json();
```

### Sign Out

```typescript
await fetch("/_ploy/auth/signout", {
  method: "POST",
  credentials: "include",
});
```

## Session Management

- **Cookie name**: `ploy_session`
- **Session duration**: 7 days by default, configurable per project
- **Cookie flags**: httpOnly, SameSite=Lax, Secure (production)

Sessions are managed via secure httpOnly cookies, preventing XSS attacks. Use `credentials: "include"` with fetch to send cookies.

## Security Features

- **Password hashing**: scrypt (N=16384, r=8, p=5); legacy PBKDF2 hashes are upgraded on sign-in
- **Session signing**: HMAC-SHA256 with per-project secrets; sessions stored as SHA-256 hashes
- **Rate limits**: 30 credential attempts per 5 minutes per IP, 10 password attempts per 15 minutes per email
- **Min password length**: 8 characters
- **httpOnly cookies**: Prevents XSS token theft

## Theme Support

Both SignInForm and SignUpForm support theming:

```tsx
// Follow system preference (default)
<SignInForm theme="auto" />

// Force light mode
<SignInForm theme="light" />

// Force dark mode
<SignInForm theme="dark" />
```

## Local Development

When using `ploy dev`, the auth endpoints are automatically available. The `@meetploy/auth-react` package detects the development environment via the `NEXT_PUBLIC_PLOY_AUTH_URL` environment variable.

## Best Practices

- Always use `credentials: "include"` when calling protected APIs
- Redirect unauthenticated users in useEffect, not during render
- Store user-specific data in the `metadata` field during signup
- Use the `useAuth` hook for reactive auth state
- Handle loading states to prevent flash of unauthenticated content
