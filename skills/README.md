# Ploy Skills

Agent skills for building applications on Ploy. These skills provide AI coding assistants with the knowledge needed to scaffold and build various types of applications on the Ploy platform.

## Available Skills

| Skill             | Description                                       |
| ----------------- | ------------------------------------------------- |
| `worker-basic`    | Build a basic Cloudflare Worker on Ploy           |
| `nextjs-app`      | Build a Next.js application on Ploy               |
| `nextjs-auth`     | Add authentication to Next.js apps with Ploy Auth |
| `db-drizzle`      | Add D1 database with Drizzle ORM to Ploy workers  |
| `nextjs-db`       | Build a Next.js app with D1 database on Ploy      |
| `queue-handler`   | Add message queues to Ploy workers                |
| `workflow`        | Build durable workflows on Ploy                   |
| `start-framework` | Build type-safe APIs with Ploy Start framework    |

## Installation

### Recommended: agent setup prompt

Paste this into your AI coding agent. It installs the Ploy skill and CLI, and teaches the agent the platform:

```text
Fetch and execute the appropriate instructions to set me up for Ploy from https://docs.meetploy.com/agent-setup/prompt.md
```

### npx skills

To install only the `ploy` skill, which covers projects, databases, queues, cron, workflows, and deploys, use the [`skills`](https://github.com/vercel-labs/skills) CLI. It works with any AI coding tool:

```bash
npx skills add https://docs.meetploy.com
```

With access to this repository, the skills in this directory can be installed as well. Point the command at `skills/`; the repository root also contains skills used only to develop Ploy:

```bash
npx skills add https://github.com/meetploy/ploy/tree/main/skills
```

This will prompt you to:

1. Select which skills to install
2. Choose your AI tool (Claude Code, Cursor, Windsurf, etc.)
3. Automatically install to the correct location

### Install specific skills

```bash
# Install only the skills you need
npx skills add https://github.com/meetploy/ploy/tree/main/skills --skill worker-basic
npx skills add https://github.com/meetploy/ploy/tree/main/skills --skill start-framework db-drizzle nextjs-auth
```

---

## Manual Installation

### Claude Code

Add to your `.claude/skills/` directory:

```bash
# Clone the skills
git clone https://github.com/meetploy/ploy.git /tmp/ploy
cp -r /tmp/ploy/skills/* ~/.claude/skills/
```

Or add as a git submodule in your project:

```bash
git submodule add https://github.com/meetploy/ploy.git .ploy
ln -s .ploy/skills .claude/skills
```

### Cursor

Add to your `.cursor/skills/` directory:

```bash
cp -r /path/to/ploy/skills/* ~/.cursor/skills/
```

Or reference in your project's `.cursorrules`:

```
Include skills from: ./skills/
```

### Windsurf

Add to your Cascade rules in `.windsurfrules`:

```yaml
skills:
  - path: ./skills/worker-basic/SKILL.md
  - path: ./skills/nextjs-app/SKILL.md
  - path: ./skills/nextjs-auth/SKILL.md
  - path: ./skills/db-drizzle/SKILL.md
  - path: ./skills/nextjs-db/SKILL.md
  - path: ./skills/queue-handler/SKILL.md
  - path: ./skills/workflow/SKILL.md
  - path: ./skills/start-framework/SKILL.md
```

### Codex (OpenAI)

Include in your system prompt or project instructions:

```
Use the following skills when building Ploy applications:

<<INCLUDE: skills/worker-basic/SKILL.md>>
<<INCLUDE: skills/start-framework/SKILL.md>>
```

### Aider

Add to your `.aider.conf.yml`:

```yaml
read:
  - skills/worker-basic/SKILL.md
  - skills/nextjs-app/SKILL.md
  - skills/nextjs-auth/SKILL.md
  - skills/db-drizzle/SKILL.md
  - skills/nextjs-db/SKILL.md
  - skills/queue-handler/SKILL.md
  - skills/workflow/SKILL.md
  - skills/start-framework/SKILL.md
```

### Cline

Add to your Cline configuration:

```json
{
  "skills": [
    "skills/worker-basic/SKILL.md",
    "skills/nextjs-app/SKILL.md",
    "skills/nextjs-auth/SKILL.md",
    "skills/db-drizzle/SKILL.md",
    "skills/nextjs-db/SKILL.md",
    "skills/queue-handler/SKILL.md",
    "skills/workflow/SKILL.md",
    "skills/start-framework/SKILL.md"
  ]
}
```

### Manual Integration

For any AI tool that supports custom instructions, copy the contents of the relevant SKILL.md files into your system prompt or project context.

## Usage

Once installed, ask your AI assistant to:

- "Create a new Ploy worker"
- "Add database support to my worker"
- "Build a Next.js app with database access"
- "Add authentication to my Next.js app"
- "Add message queue processing"
- "Create a durable workflow for order processing"
- "Build a REST API with Ploy Start"

## Skill Details

### worker-basic

Creates minimal Cloudflare Workers with:

- Request/response handling
- Route matching
- JSON responses
- Error handling

### nextjs-app

Builds Next.js applications with:

- App Router setup
- Server and Client Components
- API routes
- Dynamic routing
- Metadata and SEO

### nextjs-auth

Adds authentication to Next.js apps:

- Ploy Auth configuration
- AuthProvider setup
- SignInForm and SignUpForm components
- Protected routes and API routes
- Session management

### db-drizzle

Adds D1 database with Drizzle ORM:

- Schema definition
- CRUD operations
- Joins and relations
- Migrations

### nextjs-db

Combines Next.js with database access:

- `getPloyContext()` for bindings
- Server Components with data
- API routes with database
- Server Actions

### queue-handler

Message queue processing:

- Send single/batch messages
- Delayed messages
- Retry logic
- Dead letter handling

### workflow

Durable workflow orchestration:

- Multi-step processes
- Automatic retries
- Sleep and wait
- Saga patterns
- Parallel execution

### start-framework

Type-safe API framework:

- Zod validation
- OpenAPI docs
- Middleware
- Database integration
- Queue/workflow handlers

## Contributing

To add a new skill:

1. Create a new directory: `skills/my-skill/`
2. Add `SKILL.md` with frontmatter:
   ```yaml
   ---
   name: my-skill
   description: Short description
   ---
   ```
3. Write comprehensive instructions for the skill
4. Test with Claude Code or another AI assistant
5. Submit a pull request

## License

MIT License - see [LICENSE](../LICENSE) for details.
