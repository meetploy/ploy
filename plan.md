# Plan: File Storage (FS) Binding — R2-like API

## Overview

Add a new `fs` binding to ploy that gives users an S3/R2-like file storage API via bindings. The emulator uses local disk (`.ploy/fs/`), production uses S3-compatible storage via the broker. The API is intentionally simple: `put`, `get`, `delete`, `list`.

---

## 1. Types

**File:** `packages/types/src/fs.ts` (new)

```ts
export interface FileStorageBinding {
  put: (key: string, value: ReadableStream | ArrayBuffer | string, options?: { contentType?: string }) => Promise<void>;
  get: (key: string) => Promise<{ body: ReadableStream; contentType: string; size: number } | null>;
  delete: (key: string) => Promise<void>;
  list: (options?: { prefix?: string; limit?: number }) => Promise<{ keys: { key: string; size: number; contentType: string }[] }>;
}
```

Export from `packages/types/src/index.ts`.

---

## 2. Config

**File:** `packages/tools/src/ploy-config.ts`

- Add `fs?: Record<string, string>` to `PloyConfig` interface.
- Add validation in `validatePloyConfig()` — same pattern as cache/state (uppercase binding name, lowercase resource name).

---

## 3. Emulator Runtime

**File:** `packages/emulator/src/runtime/fs-runtime.ts` (new)

- Export `FS_RUNTIME_CODE` string constant.
- `initializeFileStorage(fsName, serviceUrl)` returns `FileStorageBinding`.
- Methods make HTTP calls to mock service:
  - `POST /fs/put` — multipart or base64-encoded body with key, contentType
  - `POST /fs/get` — returns file content + metadata
  - `POST /fs/delete` — deletes file
  - `POST /fs/list` — lists keys with optional prefix/limit

---

## 4. Emulator Service

**File:** `packages/emulator/src/services/fs-service.ts` (new)

- Handlers backed by **local filesystem** at `.ploy/fs/<fsName>/`.
- Files stored on disk at `.ploy/fs/<fsName>/<key>` (key is URL-encoded for safe filenames).
- Metadata (contentType, size) stored in the emulator SQLite DB in a new `fs_entries` table:
  ```sql
  CREATE TABLE IF NOT EXISTS fs_entries (
    fs_name TEXT NOT NULL,
    key TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (fs_name, key)
  )
  ```
- `putHandler` — writes file to disk, upserts metadata row.
- `getHandler` — reads file from disk, returns with metadata.
- `deleteHandler` — removes file + metadata row.
- `listHandler` — queries metadata table with optional `LIKE prefix%` filter.

Register routes in `packages/emulator/src/emulator.ts` (same pattern as cache/state services).

---

## 5. Emulator Bundler

**File:** `packages/emulator/src/bundler/bundler.ts`

- Import `FS_RUNTIME_CODE`.
- Add `__ploy_fs_runtime__` virtual module in `createRuntimePlugin`.
- In `generateWrapperCode`, add fs binding initialization:
  ```ts
  if (config.fs) {
    imports.push('import { initializeFileStorage } from "__ploy_fs_runtime__";');
    for (const [bindingName, fsName] of Object.entries(config.fs)) {
      bindings.push(`  ${bindingName}: initializeFileStorage("${fsName}", "${mockServiceUrl}"),`);
    }
  }
  ```

---

## 6. Emulator Dashboard Routes

**File:** `packages/emulator/src/services/dashboard-routes.ts`

Add API endpoints:
- `GET /api/fs/:binding/entries` — list files with metadata (key, size, contentType, createdAt). Supports pagination (limit/offset).
- `GET /api/fs/:binding/file/:key` — download/preview a specific file (serves raw content with Content-Type).
- `DELETE /api/fs/:binding/file/:key` — delete a file from the dashboard.

Add `fs` to the `GET /api/config` response.

---

## 7. Dev Dashboard UI

### 7a. Navigation

**File:** `packages/dev-dashboard/src/App.tsx`

- Add "File Storage" section to sidebar (same pattern as Cache/State sections).
- Route: `/fs/:binding` → `<FileStoragePage />`.

### 7b. Page Component

**File:** `packages/dev-dashboard/src/pages/FileStoragePage.tsx` (new)

- Table columns: **Key** (full path/name), **Size** (human-readable: KB/MB), **Content Type**, **Created At**.
- Pagination (20 per page).
- Auto-refresh every 5 seconds.
- MetricCard showing total file count at top.

### 7c. API Client

**File:** `packages/dev-dashboard/src/lib/api.ts`

- Add `FileStorageEntry` type: `{ key: string; size: number; contentType: string; createdAt: string }`.
- Add `fetchFileStorageEntries(bindingName, limit, offset)` function.

---

## 8. Database Schema (Platform DB)

**File:** `packages/db/src/schema.ts`

Add two new tables following existing patterns:

```ts
// File storage resource (org-scoped)
export const fileStorage = sqliteTable("file_storage", {
  id: text("id").primaryKey().$defaultFn(() => createId()),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  name: text("name").notNull(),
  organizationId: text("organization_id").notNull().references(() => organization.id),
});

// Project binding
export const projectFileStorageBinding = sqliteTable("project_file_storage_binding", {
  id: text("id").primaryKey().$defaultFn(() => createId()),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  projectId: text("project_id").notNull().references(() => project.id),
  fileStorageId: text("file_storage_id").notNull().references(() => fileStorage.id),
  bindingName: text("binding_name").notNull(),
});
```

Add relations, unique constraints (same pattern as state/cache).

---

## 9. Platform API Routes

**File:** `apps/api/src/routes/fs.ts` (new)

Organization-level:
- `GET /org/:orgId/file-storages` — list file storage resources (with binding counts).
- `GET /org/:orgId/file-storages/:fsId/entries` — list files in a storage. Queries S3 with prefix/pagination.

Project-level:
- `GET /:projectId/file-storage-bindings` — list bindings for project.
- `GET /:projectId/file-storages/:fsId/entries` — list files.

Register in `apps/api/src/index.ts`.

---

## 10. Broker Service (Production)

**File:** `apps/broker/src/routes/fs.ts` (new)

Uses `@aws-sdk/client-s3` (already a dependency in the project) or the `s3mini` lib:
- S3 key format: `fs/{organizationId}/{fsName}/{key}`
- `POST /put` — `PutObject` to S3 with content + contentType.
- `POST /get` — `GetObject` from S3, return stream + metadata.
- `POST /delete` — `DeleteObject` from S3.
- `POST /list` — `ListObjectsV2` with prefix filter.

Register in `apps/broker/src/index.ts`.

---

## 11. Handler Runtime (Production workerd)

**File:** `apps/handler/src/serve.ts`

Add `FS_RUNTIME_CODE_PRODUCTION` constant (same pattern as cache/state runtime):
- `initializeFileStorage(fsId, fsName, organizationId, serviceUrl)`
- Methods: put, get, delete, list
- Calls `http://broker/fs/*`

Add to `generateWrapperCode()`:
- Import and initialize fs bindings from deployment config.

---

## 12. Web App Pages (Org & Project)

### 12a. Organization File Storage Page

**File:** `apps/ui/src/app/dashboard/[orgId]/(organization)/file-storage/page.tsx` (new)

- Same pattern as `state/page.tsx` and `databases/page.tsx`.
- Project filter dropdown.
- File storage selector.
- Table showing files with key, size, contentType.
- Pagination + search.

### 12b. Project File Storage Page

**File:** `apps/ui/src/app/dashboard/[orgId]/[projectId]/file-storage/page.tsx` (new)

- Server component that fetches file storage bindings.
- Shows `FileStorageNotConfigured` if none.
- Otherwise renders client component with file browser.

**File:** `apps/ui/src/app/dashboard/[orgId]/[projectId]/file-storage/_components/file-storage-page-client.tsx` (new)

- Binding selector, search, paginated table of entries.

### 12c. Navigation

Update sidebar/nav in the web app layout to include "File Storage" link (same pattern as DB/Cache/State).

---

## 13. E2E Test: `examples/fs-simple/`

### 13a. Project Structure

Copy `examples/cache-simple/` and adapt:

```
examples/fs-simple/
  ploy.yaml          # kind: dynamic, fs: { FILES: default }
  package.json
  tsconfig.json
  src/
    index.ts          # Worker with /put, /get, /delete, /list endpoints
  env.d.ts            # FileStorageBinding type for FILES binding
  emulator.e2e.ts     # Emulator e2e tests
  build.e2e.ts        # Full e2e tests (real services)
```

### 13b. `ploy.yaml`
```yaml
kind: dynamic
build: pnpm build
out: dist
fs:
  FILES: default
```

### 13c. Worker (`src/index.ts`)
```ts
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/put" && request.method === "POST") {
      const formData = await request.formData();
      const key = formData.get("key") as string;
      const file = formData.get("file") as File;
      await env.FILES.put(key, file.stream(), { contentType: file.type });
      return Response.json({ success: true });
    }

    if (url.pathname === "/get") {
      const key = url.searchParams.get("key")!;
      const result = await env.FILES.get(key);
      if (!result) return new Response("Not found", { status: 404 });
      return new Response(result.body, {
        headers: { "Content-Type": result.contentType },
      });
    }

    if (url.pathname === "/delete" && request.method === "POST") {
      const { key } = await request.json();
      await env.FILES.delete(key);
      return Response.json({ success: true });
    }

    if (url.pathname === "/list") {
      const prefix = url.searchParams.get("prefix") || undefined;
      const result = await env.FILES.list({ prefix });
      return Response.json(result);
    }

    return new Response("FS Test Worker");
  },
};
```

### 13d. Emulator E2E Test (`emulator.e2e.ts`)

Tests (mirroring cache-simple pattern):
1. Root endpoint returns "FS Test Worker".
2. Put a file, then get it back — verify content and content-type.
3. Get a non-existent key — returns 404.
4. Delete a file, then get — returns 404.
5. Put multiple files, list all — verify keys returned.
6. List with prefix filter — only matching keys returned.
7. Overwrite a file — get returns updated content.

### 13e. Full E2E Test (`build.e2e.ts`)

Tests (mirroring cache-simple pattern):
1. Build succeeds.
2. Upload to S3 succeeds.
3. Deploy and serve — root endpoint works.
4. Put + get file through deployed worker.
5. Delete + verify deletion.
6. List files.

---

## 14. E2E Test Utilities

**File:** `vitest/setup/e2e-utils.ts`

- Add `FileStorageBinding` interface: `{ bindingName: string; fsName: string; fsId?: string }`.
- Add `fileStorageBindings` to `TestConfig`.
- In `setupTestDatabase`: handle fs bindings (create fileStorage resource + projectFileStorageBinding).
- In `cleanupTestDatabase`: delete fs bindings + resources.
- Auto-discover from `ploy.yaml` `fs` config.

---

## 15. Documentation

**File:** `apps/docs/content/features/file-storage.mdx` (new)

Sections:
- Overview — what it is, when to use it.
- Configuration — `ploy.yaml` example with `fs:` block.
- Type definitions — `env.d.ts` setup.
- API reference — `put`, `get`, `delete`, `list` with signatures and examples.
- Common patterns — storing user uploads, serving images, organizing with prefixes.
- Multiple bindings example.
- Differences from state/cache (binary-capable, no TTL, designed for files not strings).

---

## 16. Claude Skill

**File:** `skills/file-storage/SKILL.md` (new)

Following the same frontmatter + markdown format as `skills/state/SKILL.md`:
- Name, description in frontmatter.
- Project setup instructions (ploy.yaml, env.d.ts, types).
- API documentation with code examples.
- Common patterns.
- Best practices (key naming, content types, size considerations).

---

## File Change Summary

| Area | Files | New/Modified |
|------|-------|-------------|
| Types | `packages/types/src/fs.ts`, `packages/types/src/index.ts` | New + Modified |
| Config | `packages/tools/src/ploy-config.ts` | Modified |
| Emulator Runtime | `packages/emulator/src/runtime/fs-runtime.ts` | New |
| Emulator Service | `packages/emulator/src/services/fs-service.ts` | New |
| Emulator Core | `packages/emulator/src/emulator.ts` | Modified |
| Emulator Bundler | `packages/emulator/src/bundler/bundler.ts` | Modified |
| Emulator Dashboard Routes | `packages/emulator/src/services/dashboard-routes.ts` | Modified |
| Dev Dashboard UI | `packages/dev-dashboard/src/App.tsx`, `pages/FileStoragePage.tsx`, `lib/api.ts` | Modified + New |
| DB Schema | `packages/db/src/schema.ts` | Modified |
| Platform API | `apps/api/src/routes/fs.ts`, `apps/api/src/index.ts` | New + Modified |
| Broker | `apps/broker/src/routes/fs.ts`, `apps/broker/src/index.ts` | New + Modified |
| Handler | `apps/handler/src/serve.ts` | Modified |
| Web App (Org) | `apps/ui/.../file-storage/page.tsx` | New |
| Web App (Project) | `apps/ui/.../file-storage/page.tsx`, `_components/...` | New |
| Web App Nav | sidebar/layout component | Modified |
| E2E Example | `examples/fs-simple/` (all files) | New |
| E2E Utils | `vitest/setup/e2e-utils.ts` | Modified |
| Docs | `apps/docs/content/features/file-storage.mdx` | New |
| Skill | `skills/file-storage/SKILL.md` | New |

**Estimated ~25 new/modified files total.**

---

## Implementation Order

1. Types + Config (foundation)
2. DB Schema (needed by API/broker)
3. Emulator: runtime → service → bundler → dashboard routes
4. Dev Dashboard UI (FileStoragePage)
5. Broker service (production S3 backend)
6. Handler runtime (production workerd injection)
7. Platform API routes
8. Web App pages (org + project)
9. E2E example project + tests (emulator + full)
10. E2E utils update
11. Docs page
12. Claude skill
