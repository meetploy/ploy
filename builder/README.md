# Ploy Builder

This directory contains the base template for building documentation sites from MDX files.

## How it works

1. The worker receives a GitHub push event for a connected repository
2. MDX files from the repository are synced to the database
3. The worker copies this builder template to a temporary directory
4. MDX files from the database are written to the `content/` directory
5. `pnpm install && pnpm run build` is executed
6. The generated static files in the `out/` directory are uploaded to S3-compatible storage
7. The temporary directory is cleaned up

## Configuration

This builder uses:

- **Next.js** with static export (`output: "export"`)
- **Fumadocs** for documentation layout and MDX processing
- **Tailwind CSS** for styling

## Structure

```
builder/
├── app/
│   ├── layout.tsx           # Root layout with Fumadocs provider
│   ├── page.tsx             # Redirects to /docs
│   └── docs/
│       ├── layout.tsx       # Docs layout
│       └── [[...slug]]/
│           └── page.tsx     # Dynamic docs page
├── content/                 # MDX files (populated by worker)
├── lib/
│   └── source.ts            # Fumadocs source configuration
├── next.config.mjs          # Next.js config with static export
├── source.config.ts         # Fumadocs MDX config
└── package.json             # Dependencies
```

## Local Development

To test the builder locally:

```bash
cd builder
pnpm install

# Add some MDX files to content/
echo "---\ntitle: Test\n---\n\n# Test Page" > content/test.mdx

# Build
pnpm run build

# The output will be in the out/ directory
```

## Environment Variables

The builder itself doesn't require environment variables, but the worker that uses it requires:

- `S3_ENDPOINT` - S3-compatible storage endpoint
- `S3_REGION` - S3 region
- `S3_BUCKET` - S3 bucket name
- `S3_ACCESS_KEY_ID` - S3 access key
- `S3_SECRET_ACCESS_KEY` - S3 secret key
- `CDN_URL` (optional) - CDN URL for serving deployed sites
