---
section: "deploy"
slug: "react"
order: 2
title: "React hosting, with an API and a database when you need them"
label: "React hosting"
metaTitle: "React hosting with an API and a database"
description: "Host a Vite React app as static files, or give it a TypeScript API and a SQL database in the same project. Includes every file to copy and the limits."
answer: "To host a React app on Ploy, build it with Vite and add a ploy.yaml with kind: static. When the app needs a server, switch to kind: dynamic and add worker/index.ts: the API and a SQL database then run on the same domain as the React app, without CORS setup."
updated: "2026-12-25"
project: "react-app"
docs:
  - label: "Vite on Ploy"
    href: "https://docs.meetploy.com/vite"
  - label: "Databases"
    href: "https://docs.meetploy.com/databases"
  - label: "React sign-in components"
    href: "https://docs.meetploy.com/auth/react"
related:
  - label: "Tutorial: deploy React and Vite step by step"
    href: "/blog/deploy-react-vite-app-on-ploy"
  - label: "Next.js hosting"
    href: "/deploy/nextjs"
  - label: "Static sites on Ploy"
    href: "/features/static-sites"
  - label: "Pricing"
    href: "/pricing"
---

## Host a React app without a server

A React app built with Vite is a folder of static files. Add this `ploy.yaml` next to `package.json`:

```yaml
kind: static
build: npm run build
out: dist
```

That is all for a site without its own API.

## Add an API and a database

The example below is a complete React app that counts visits in a SQL database. Create a folder with these files.

`package.json`:

```json
{
  "name": "react-app",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "ploy dev",
    "build": "ploy vite build"
  },
  "dependencies": {
    "react": "^19.2.3",
    "react-dom": "^19.2.3"
  },
  "devDependencies": {
    "@meetploy/cli": "latest",
    "@meetploy/types": "latest",
    "@meetploy/vite": "latest",
    "@vitejs/plugin-react": "^5.0.0",
    "vite": "^7.0.0"
  }
}
```

`ploy.yaml` serves the React app, sends `/api/*` to the server code, and declares the database:

```yaml
kind: dynamic
build: npm run build
out: dist
assets:
  binding: ASSETS
  not_found_handling: single-page-application
  run_worker_first:
    - /api/*
db:
  DB: react_app
```

`vite.config.ts`:

```ts
import { ploy } from "@meetploy/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), ...ploy()],
});
```

`migrations/001_create_visits.sql`:

```sql
CREATE TABLE visits (id INTEGER PRIMARY KEY AUTOINCREMENT);
```

The API in `worker/index.ts`:

```ts
import type { Database } from "@meetploy/types";

interface Env {
  DB: Database;
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/api/visits" || request.method !== "POST") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    const row = await env.DB.prepare(
      "INSERT INTO visits DEFAULT VALUES RETURNING id AS visits",
    ).first();
    return Response.json(row);
  },
};
```

`index.html`:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>React app</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

The React app in `src/main.tsx`:

```tsx
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

function App() {
  const [visits, setVisits] = useState<number>();

  useEffect(() => {
    fetch("/api/visits", { method: "POST" })
      .then((response) => response.json() as Promise<{ visits: number }>)
      .then((data) => setVisits(data.visits));
  }, []);

  return <h1>{visits === undefined ? "Loading" : `Visits: ${visits}`}</h1>;
}

createRoot(document.getElementById("root")!).render(<App />);
```

Then run it:

```bash
printf 'node_modules\ndist\n.ploy\n.env\n' > .gitignore
npm install
npm run dev
```

Open `http://localhost:3000`. The table is created on start, and each reload raises the number.

<!-- deploy -->

## Which kind of project do I need?

| Your app                                                             | `kind`                                          |
| -------------------------------------------------------------------- | ----------------------------------------------- |
| React app that calls someone else's API, a portfolio, a landing page | `static`                                        |
| React app with its own API, database, sign-in, or secrets            | `dynamic` with `worker/index.ts`                |
| Pages that must be rendered on the server for search engines         | `nextjs`, see [Next.js hosting](/deploy/nextjs) |

Never put a secret key into React code: everything in the browser bundle is public. Keep it as an environment variable, and call the other service from `worker/index.ts`.

## What does not work

- **No global network.** Files and API are served from one region, in the central United States. A site for visitors on every continent loads faster from a host with many locations, such as Cloudflare, Netlify, or Vercel.
- **No Node.js server.** An Express app does not run as it is. The API is a function that receives a request and returns a response.
- **No Create React App preset.** Its build output is `build`, not `dist`, so set `out: build`.

## FAQ

### What is the best hosting for a React app?

For a React app without a server, any static host works, and Cloudflare, Netlify, and Vercel have free plans and many locations. If the app also needs an API, a database, or background jobs, a host that runs all of them in one project saves you a second provider and the CORS setup. Ploy is one of those.

### Do I need Next.js to add a backend to React?

No. On Ploy a Vite React app gets a backend by adding worker/index.ts. Next.js is worth it when pages must be rendered on the server.

### How do client-side routes work after a reload?

The setting not_found_handling: single-page-application returns index.html for paths that are not files, so React Router and similar routers work after a reload.
