# Ploy

Ploy is an open-source, self-hostable serverless deployment platform. Deploy web applications and serverless workers with GitHub integration, automatic builds, and powerful runtime primitives—all on your own infrastructure.

## Features

### Deployment Platform

- **GitHub Integration**: Connect repositories and deploy automatically on every push
- **Branch Deployments**: Each branch gets its own deployment URL for easy testing
- **Automatic Builds**: Zero-config deployments for Next.js, React, Vue, and more
- **Custom Domains**: Connect your own domains to your deployments
- **Build Logs**: Real-time build logs and deployment status tracking

### Serverless Runtime

- **Workers**: Deploy serverless functions using Cloudflare's workerd runtime with fast cold starts
- **SQLite Databases**: D1-compatible SQLite databases that persist across deployments
- **Message Queues**: Durable message queues for background job processing with automatic retries
- **Workflows**: Multi-step durable workflows with state persistence and automatic recovery
- **AI Integration**: Built-in OpenAI-compatible AI gateway for building AI-powered applications
- **Authentication**: Managed user authentication with email/password and session management

### Developer Experience

- **CLI Tool**: Local development with `ploy dev` and hot reloading
- **Local Emulator**: Full-featured emulator for databases, queues, and workflows
- **TypeScript First**: Full TypeScript support with type generation
- **Next.js Support**: Deep integration with Next.js App Router

## Getting Started

### Hosted Version

For immediate use without setup, visit [meetploy.com](https://meetploy.com) to create an account.

### Self-Hosted

Deploy Ploy on your own infrastructure for complete control over your data.

### Quick Start

1. Install the CLI:
   ```bash
   npm install -g @meetploy/cli
   ```

2. Create a new project:
   ```bash
   ploy init my-worker
   cd my-worker
   ```

3. Start development:
   ```bash
   ploy dev
   ```

4. Deploy:
   ```bash
   git push  # Ploy handles the rest
   ```

## Documentation

Visit [meetploy.com/docs](https://meetploy.com/docs) for full documentation.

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

### Apps

- `apps/api` - Backend API with GitHub integration, authentication, and webhooks
- `apps/ui` - Dashboard and application frontend (Next.js)
- `apps/docs` - Documentation site (Fumadocs)
- `apps/handler` - Edge handler using Cloudflare workerd runtime
- `apps/builder` - Background builder for repository syncing and builds
- `apps/worker` - Background job processor
- `apps/internal` - Internal API for handler-to-backend communication
- `apps/broker` - Message broker for queue and workflow coordination
- `apps/db` - SQLite database service for D1 compatibility
- `apps/dns-resolver` - Custom DNS resolver for deployment routing
- `apps/backup` - Database backup service

### Packages

- `@meetploy/cli` - Command-line interface for local development
- `@meetploy/emulator` - Local development emulator
- `@meetploy/start` - SDK for building workers with queues, workflows, and databases
- `@meetploy/nextjs` - Next.js integration package
- `@meetploy/types` - TypeScript type definitions
- `@meetploy/auth-react` - React components for Ploy Auth
- `@meetploy/db` - Database schema and migrations (Drizzle ORM)
- `@meetploy/cache` - Redis caching layer
- `@meetploy/logger` - Structured logging
- `@meetploy/instrumentation` - OpenTelemetry instrumentation
- `@meetploy/shared` - Lightweight shared utilities (works in workerd)
- `@meetploy/tools` - Internal utilities (Node.js only)
- `@meetploy/storybook` - Shared UI components
- `@meetploy/mcp` - Model Context Protocol integration
- `@meetploy/dev-dashboard` - Local development dashboard UI

### Other Directories

- `examples/` - Example projects demonstrating various features
- `infra/` - Infrastructure and deployment configurations
- `ee/` - Enterprise edition features
- `templates/` - Project templates for `ploy init`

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
