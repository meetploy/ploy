---
name: nextjs-db
description: Build a Next.js app with D1 database on Ploy
---

# Ploy Next.js with Database

You are an expert at building Next.js applications with D1 database access on Ploy. When the user asks you to create a Next.js app with database, or add persistence to a Next.js project, follow these instructions.

## Project Setup

Create a Next.js project with database support:

```
my-nextjs-app/
├── app/
│   ├── layout.tsx
│   ├── page.tsx
│   └── api/
│       └── users/
│           └── route.ts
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
db:
  DB: default
```

With additional bindings:

```yaml
kind: dynamic
build: pnpm build
out: .next/standalone
db:
  DB: default
queue:
  TASKS: tasks
workflow:
  DATA_FLOW: data_processing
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
    "@meetploy/nextjs": "latest",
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

// Initialize Ploy bindings for development
if (process.env.NODE_ENV === "development") {
  import("@meetploy/nextjs").then(({ initPloyForDev }) => {
    initPloyForDev();
  });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// For monorepos
const monorepoRoot = join(__dirname, "../../");

/** @type {import('next').NextConfig} */
const config = {
  output: "standalone",
  outputFileTracingRoot: monorepoRoot,
  turbopack: {
    root: monorepoRoot,
  },
};

export default config;
```

### env.d.ts

```typescript
import type { D1Database, QueueBinding, WorkflowBinding } from "@meetploy/types";

declare global {
  interface PloyEnv {
    DB: D1Database;
    TASKS?: QueueBinding;
    DATA_FLOW?: WorkflowBinding;
  }
}

export {};
```

## Using getPloyContext()

The `@meetploy/nextjs` package provides `getPloyContext()` to access Ploy bindings in Server Components and API routes.

### Server Component with Database

```tsx
// app/page.tsx
import { getPloyContext } from "@meetploy/nextjs";

interface User {
  id: number;
  name: string;
  email: string;
  created_at: string;
}

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const { env } = getPloyContext();

  let users: User[] = [];
  let error: string | null = null;

  try {
    const result = await env.DB.prepare("SELECT * FROM users ORDER BY id DESC")
      .all<User>();
    users = result.results;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  return (
    <main>
      <h1>Users</h1>
      {error ? (
        <p>Error: {error}</p>
      ) : (
        <ul>
          {users.map((user) => (
            <li key={user.id}>{user.name} ({user.email})</li>
          ))}
        </ul>
      )}
    </main>
  );
}
```

### API Route with Database

```typescript
// app/api/users/route.ts
import { NextResponse } from "next/server";
import { getPloyContext } from "@meetploy/nextjs";

interface User {
  id: number;
  name: string;
  email: string;
}

// GET all users
export async function GET() {
  const { env } = getPloyContext();

  try {
    const result = await env.DB.prepare("SELECT * FROM users").all<User>();
    return NextResponse.json({
      success: true,
      users: result.results,
      count: result.results.length,
    });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

// POST new user
export async function POST(request: Request) {
  const { env } = getPloyContext();

  try {
    const body = await request.json();

    if (!body.name || !body.email) {
      return NextResponse.json(
        { success: false, error: "Name and email are required" },
        { status: 400 }
      );
    }

    const result = await env.DB.prepare(
      "INSERT INTO users (name, email) VALUES (?, ?)"
    )
      .bind(body.name, body.email)
      .run();

    return NextResponse.json({
      success: true,
      meta: result.meta,
    });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
```

### Dynamic API Route

```typescript
// app/api/users/[id]/route.ts
import { NextResponse } from "next/server";
import { getPloyContext } from "@meetploy/nextjs";

interface User {
  id: number;
  name: string;
  email: string;
}

// GET single user
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { env } = getPloyContext();
  const { id } = await params;

  try {
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?")
      .bind(parseInt(id))
      .first<User>();

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    return NextResponse.json({ user });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

// PUT update user
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { env } = getPloyContext();
  const { id } = await params;
  const body = await request.json();

  try {
    await env.DB.prepare("UPDATE users SET name = ?, email = ? WHERE id = ?")
      .bind(body.name, body.email, parseInt(id))
      .run();

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

// DELETE user
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { env } = getPloyContext();
  const { id } = await params;

  try {
    await env.DB.prepare("DELETE FROM users WHERE id = ?")
      .bind(parseInt(id))
      .run();

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
```

## Database Initialization

### app/api/init/route.ts

```typescript
import { NextResponse } from "next/server";
import { getPloyContext } from "@meetploy/nextjs";

export async function POST() {
  const { env } = getPloyContext();

  try {
    await env.DB.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        created_at INTEGER DEFAULT (strftime('%s', 'now'))
      )
    `);

    return NextResponse.json({ success: true, message: "Database initialized" });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
```

## Form Handling with Server Actions

```tsx
// app/users/new/page.tsx
import { redirect } from "next/navigation";
import { getPloyContext } from "@meetploy/nextjs";

async function createUser(formData: FormData) {
  "use server";

  const { env } = getPloyContext();
  const name = formData.get("name") as string;
  const email = formData.get("email") as string;

  await env.DB.prepare("INSERT INTO users (name, email) VALUES (?, ?)")
    .bind(name, email)
    .run();

  redirect("/users");
}

export default function NewUserPage() {
  return (
    <form action={createUser}>
      <input name="name" placeholder="Name" required />
      <input name="email" type="email" placeholder="Email" required />
      <button type="submit">Create User</button>
    </form>
  );
}
```

## Using Queue Bindings

```typescript
// app/api/send-task/route.ts
import { NextResponse } from "next/server";
import { getPloyContext } from "@meetploy/nextjs";

export async function POST(request: Request) {
  const { env } = getPloyContext();
  const body = await request.json();

  try {
    const { messageId } = await env.TASKS!.send({
      type: "process-data",
      payload: body,
    });

    return NextResponse.json({ success: true, messageId });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
```

## Using Workflow Bindings

```typescript
// app/api/trigger-workflow/route.ts
import { NextResponse } from "next/server";
import { getPloyContext } from "@meetploy/nextjs";

export async function POST(request: Request) {
  const { env } = getPloyContext();
  const body = await request.json();

  try {
    const { executionId } = await env.DATA_FLOW!.trigger({
      input: body,
    });

    return NextResponse.json({ success: true, executionId });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
```

## Best Practices

- Use `export const dynamic = "force-dynamic"` for pages that need real-time data
- Always use `getPloyContext()` inside the request handler, not at module level
- Handle errors gracefully and return proper HTTP status codes
- Use prepared statements with `.bind()` for security
- Initialize database tables via an API endpoint or migration script
- Keep Server Components as the default; use Client Components only when needed
- Use Server Actions for form handling to simplify data mutations
