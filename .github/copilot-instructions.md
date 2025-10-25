# Copilot Instructions

## Drizzle ORM Queries

Always use `.findFirst()` / `.findMany()` for read queries with inline object syntax and prefer this over imported helpers like `eq()`, `and()`, `or()` from `drizzle-orm` or `@ploy/db`. Imported helpers should only be used in either complex queries or write queries.

**Correct:**

```typescript
const installation = await db.query.githubInstallation.findFirst({
  where: {
    id: { eq: repository.githubInstallationId },
    deleted: false,
  },
});
```

**Wrong:**

```typescript
import { eq, and } from "drizzle-orm";

const installation = await db.query.githubInstallation.findFirst({
  where: and(
    eq(githubInstallation.id, repository.githubInstallationId),
    eq(githubInstallation.deleted, false),
  ),
});
```
