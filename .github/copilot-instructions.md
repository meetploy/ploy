# Copilot Instructions

## Writing or reviewing code

Drizzle should always prefer .findFirst/.findMany for read queries where possible (unless the query is complex).
Also prefer using the object syntax instead of raw SQL strings or using imported methods from drizzle-orm/sql.
