# Ploy Worker

A serverless worker created with [Ploy](https://meetploy.com).

## Getting Started

Install dependencies:

```bash
pnpm install
```

Generate Ploy types:

```bash
pnpm types
```

Run the development server:

```bash
pnpm dev
```

Open [http://localhost:8787](http://localhost:8787) in your browser.

## Project Structure

```
src/
  index.ts      # Worker entry point
ploy.yaml       # Ploy configuration
```

## Scripts

- `pnpm dev` - Start the development server
- `pnpm types` - Generate Ploy types into `env.d.ts`
- `pnpm build` - Build the worker

## Learn More

- [Ploy Documentation](https://docs.meetploy.com)
