# Copilot Instructions

## Drizzle ORM Queries

Always use `.findFirst()` / `.findMany()` for read queries with inline object syntax and prefer this over imported helpers like `eq()`, `and()`, `or()` from `drizzle-orm` or `@ploy/db`.
This does not apply to complex queries or write queries such as .update, .insert or .delete.
