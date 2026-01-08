# Copilot Instructions

## Drizzle ORM Queries

Always use `.findFirst()` / `.findMany()` for read queries with object syntax and prefer this over imported helpers from `drizzle-orm` or `@meetploy/db`.
This does not apply to complex queries or write queries such as .update, .insert or .delete.
