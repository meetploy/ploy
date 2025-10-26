# Copilot Instructions

## Drizzle ORM Queries

Always use `.findFirst()` / `.findMany()` for read queries with inline object syntax and prefer this over imported helpers like `eq()`, `and()`, `or()` from `drizzle-orm` or `@ploy/db`.
