# Ploy

Ploy is an open-source serverless deployment platform that lets you deploy Next.js applications with Vercel-like features on your own infrastructure:

- Push to deploy with automatic builds from GitHub
- Auto-preview deployments for every pull request
- Serverless architecture with scale to zero
- GitHub integration with webhook support
- Deployment logs and status tracking
- Custom domain support

## Features

- **Next.js First**: Full support for App Router, API routes, and edge runtime
- **Auto Preview Deploys**: Every PR gets a unique deployment URL
- **Serverless by Default**: Automatic scaling with scale to zero capabilities
- **GitHub Integration**: Seamless repository syncing and automated deployments
- **Self-Hosted**: Deploy on your own infrastructure for complete control

## Getting Started

You can use Ploy in two ways:

- **Hosted Version**: For immediate use without setup, visit [meetploy.com](https://meetploy.com) to create an account and get an API key.
- **Self-Hosted**: Deploy Ploy on your own infrastructure for complete control over your data and configuration.

### Quick Start

1. Connect your GitHub repository
2. Configure your project settings
3. Push your code - Ploy handles the rest

Your deployments will be automatically built and deployed with instant previews for every pull request.

## Development Setup

1. Install dependencies:

   ```bash
   pnpm install
   ```

2. Start development servers:

   ```bash
   pnpm dev
   ```

3. Build for production:

   ```bash
   pnpm build
   ```

4. Run tests:
   ```bash
   pnpm test:unit                            # Run unit tests
   pnpm test:e2e                             # Run all e2e tests
   pnpm test:e2e examples/worker-simple      # Run specific e2e test
   ```

## Folder Structure

- `apps/ui`: Next.js frontend dashboard
- `apps/api`: Hono backend API
- `apps/handler`: Edge handler for deployment serving
- `apps/builder`: Background builder for repository syncing and builds
- `apps/docs`: Documentation site
- `packages/db`: Drizzle ORM schema and migrations
- `packages/shared`: Shared types and utilities

## License

Ploy is available under a dual license:

- **Open Source**: Core functionality is licensed under AGPLv3 - see the [LICENSE](LICENSE) file for details.
- **Enterprise**: Commercial features in the `ee/` directory require an Enterprise license - see [ee/LICENSE](ee/LICENSE) for details.

### Enterprise features include:

- Advanced billing and subscription management
- Extended deployment logs retention (90 days vs 3 days)
- Advanced deployment analytics
- Team and organization management
- Priority support
- Custom deployment configurations

For enterprise licensing, please contact us at contact@meetploy.com
