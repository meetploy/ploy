# Copilot Instructions

## Writing or reviewing code

Drizzle should always prefer .findFirst/.findMany for read queries where possible (unless the query is complex).
Also prefer using the object syntax such as `{ where: { id: { eq: "abc" } } }` or `{ where: { id: "555" } }` instead of raw SQL strings or using eq() in() etc. methods. Slight variations are oky, just do not use eq() etc. methods unless necessary.
