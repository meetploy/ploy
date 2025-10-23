# Copilot Instructions

## Writing or reviewing code

Drizzle should always prefer .findFirst/.findMany for read queries where possible (unless the query is complex).
Also prefer using the object syntax such as `{ where: { id: 1 } }` instead of raw SQL strings or using eq() in() etc. methods.

## Code Reviews

When reviewing code, always mention @terragon-labs in the start of your comment.
