---
name: nextjs-app
description: Build a Next.js application on Ploy
---

# Ploy Next.js Application

You are an expert at building Next.js applications deployed on Ploy. When the user asks you to create a Next.js app, React application with SSR, or dynamic web application, follow these instructions.

## Project Setup

Create a new Next.js project with this structure:

```
my-nextjs-app/
├── app/
│   ├── layout.tsx
│   ├── page.tsx
│   └── api/
│       └── hello/
│           └── route.ts
├── public/
├── env.d.ts
├── next.config.mjs
├── package.json
├── tsconfig.json
└── ploy.yaml
```

## Configuration

### ploy.yaml

```yaml
kind: dynamic
build: pnpm build
out: .next/standalone
```

For static-only sites:

```yaml
kind: static
build: pnpm build
out: out
```

### package.json

```json
{
  "name": "my-nextjs-app",
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start"
  },
  "dependencies": {
    "next": "^15.0.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@types/node": "^20.0.0",
    "@types/react": "^19.0.0",
    "typescript": "^7.1.2"
  }
}
```

### next.config.mjs

```javascript
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** @type {import('next').NextConfig} */
const config = {
  output: "standalone",
};

export default config;
```

For monorepos, add:

```javascript
const monorepoRoot = join(__dirname, "../../");

const config = {
  output: "standalone",
  outputFileTracingRoot: monorepoRoot,
  turbopack: {
    root: monorepoRoot,
  },
};
```

### tsconfig.json

```json
{
  "compilerOptions": {
    "lib": ["dom", "dom.iterable", "esnext"],
    "allowJs": true,
    "skipLibCheck": true,
    "strict": true,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "preserve",
    "incremental": true,
    "plugins": [{ "name": "next" }],
    "paths": {
      "@/*": ["./*"]
    }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
```

## App Router Implementation

### app/layout.tsx

```tsx
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "My App",
  description: "Built with Next.js on Ploy",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
```

### app/page.tsx

```tsx
export default function HomePage() {
  return (
    <main>
      <h1>Welcome to My App</h1>
      <p>Deployed on Ploy</p>
    </main>
  );
}
```

### Server Components (Default)

```tsx
// app/users/page.tsx
async function getUsers() {
  const res = await fetch("https://api.example.com/users");
  return res.json();
}

export default async function UsersPage() {
  const users = await getUsers();

  return (
    <ul>
      {users.map((user) => (
        <li key={user.id}>{user.name}</li>
      ))}
    </ul>
  );
}
```

### Client Components

```tsx
"use client";

import { useState } from "react";

export default function Counter() {
  const [count, setCount] = useState(0);

  return (
    <button onClick={() => setCount(count + 1)}>
      Count: {count}
    </button>
  );
}
```

## API Routes

### app/api/hello/route.ts

```typescript
import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({ message: "Hello from API!" });
}

export async function POST(request: Request) {
  const body = await request.json();

  return NextResponse.json({
    received: body,
    timestamp: Date.now(),
  });
}
```

### Dynamic API Routes

```typescript
// app/api/users/[id]/route.ts
import { NextResponse } from "next/server";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  return NextResponse.json({ userId: id });
}
```

## Dynamic Routes

### app/posts/[slug]/page.tsx

```tsx
interface Props {
  params: Promise<{ slug: string }>;
}

export default async function PostPage({ params }: Props) {
  const { slug } = await params;

  return <h1>Post: {slug}</h1>;
}

// Generate static params for SSG
export async function generateStaticParams() {
  const posts = await getPosts();

  return posts.map((post) => ({
    slug: post.slug,
  }));
}
```

## Metadata and SEO

```tsx
// app/page.tsx
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Home | My App",
  description: "Welcome to my application",
  openGraph: {
    title: "Home | My App",
    description: "Welcome to my application",
    images: ["/og-image.png"],
  },
};
```

### Dynamic Metadata

```tsx
// app/posts/[slug]/page.tsx
import type { Metadata } from "next";

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPost(slug);

  return {
    title: post.title,
    description: post.excerpt,
  };
}
```

## Environment Variables

Access in server components and API routes:

```typescript
const apiUrl = process.env.API_URL;
const apiKey = process.env.API_KEY;
```

For client-side (must be prefixed with `NEXT_PUBLIC_`):

```typescript
const publicUrl = process.env.NEXT_PUBLIC_APP_URL;
```

## Deployment

1. Set `output: "standalone"` in next.config.mjs
2. Use `kind: dynamic` in ploy.yaml
3. Commit and push to GitHub
4. Ploy automatically builds and deploys

## Best Practices

- Use Server Components by default for better performance
- Add `"use client"` only when needed (interactivity, hooks)
- Use `generateStaticParams` for static generation of dynamic routes
- Keep API routes lightweight, use external services for heavy processing
- Use Next.js Image component for optimized images
- Implement proper error boundaries and loading states
