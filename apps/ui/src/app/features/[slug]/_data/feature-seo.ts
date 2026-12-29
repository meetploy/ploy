import type { FaqItem } from "@/lib/faq";

/**
 * Search-facing content for each feature page: the title and description that
 * carry the query people type, an answer-first definition, how it works, the
 * limits, an FAQ, and the guides, comparisons, and docs the page links to.
 *
 * Kept apart from `features.tsx` so this copy never lands in a client bundle.
 * Every number here is taken from the docs; when the docs change, change it
 * here and bump `FEATURES_REVIEWED`.
 */
export const FEATURES_REVIEWED = "2026-11-18";

interface FeatureLink {
	label: string;
	href: string;
}

export interface FeatureSeo {
	/** Document title, without the site suffix. Keep under 55 characters. */
	seoTitle: string;
	/** Meta description, at most 160 characters. */
	seoDescription: string;
	/** The question the page answers and a 40 to 60 word answer quotable alone. */
	answer: { question: string; text: string };
	howItWorks: { title: string; body: string }[];
	limits?: { columns: string[]; rows: string[][]; note?: string };
	faq: FaqItem[];
	/** Blog guides, as paths on this site. */
	guides: FeatureLink[];
	/** Docs pages, as paths appended to the docs URL. */
	docs: FeatureLink[];
	/** Slugs of /compare pages. */
	compare: string[];
	/** Slugs of /alternatives pages. */
	alternatives: string[];
}

const PLAN_COLUMNS = ["Limit", "Free", "Pro", "Enterprise"];
const SELF_HOST_NOTE =
	"Managed cloud limits. Self-hosted installs set their own.";

const guide = {
	website: {
		label: "Create a website with a database",
		href: "/use-cases/website-with-database",
	},
	nextjsJobs: {
		label: "Next.js background jobs",
		href: "/use-cases/nextjs-background-jobs",
	},
	mcp: {
		label: "Host an MCP server",
		href: "/use-cases/mcp-server",
	},
	backend: {
		label: "Backend hosting for TypeScript APIs",
		href: "/use-cases/backend-hosting",
	},
	agents: {
		label: "Deploy an AI agent",
		href: "/use-cases/ai-agents",
	},
	coding: {
		label: "Deploy with a coding agent",
		href: "/use-cases/coding-agents",
	},
	react: {
		label: "React hosting",
		href: "/deploy/react",
	},
	cheapDatabase: {
		label: "Cheap database hosting compared",
		href: "/learn/cheap-database-hosting",
	},
	nextjs: {
		label: "Deploy Next.js on Ploy",
		href: "/blog/deploy-nextjs-on-ploy",
	},
	vite: {
		label: "Deploy a React (Vite) app on Ploy",
		href: "/blog/deploy-react-vite-app-on-ploy",
	},
	tanstack: {
		label: "Deploy TanStack Start on Ploy",
		href: "/blog/deploy-tanstack-start-on-ploy",
	},
	start: {
		label: "Build a serverless backend in one TypeScript file",
		href: "/blog/ploy-start-serverless-backend",
	},
	database: {
		label: "Launch an app with a SQLite database included",
		href: "/blog/launch-app-with-database-included",
	},
	jobs: {
		label: "Background jobs: queues, workflows, and cron",
		href: "/blog/background-jobs-queues-workflows",
	},
	telegram: {
		label: "How to make a Telegram bot",
		href: "/blog/telegram-bot-on-ploy",
	},
	ai: {
		label: "Build an AI app with the AI gateway",
		href: "/blog/build-ai-app-with-ploy-ai-gateway",
	},
	services: {
		label: "Serverless microservices with service bindings",
		href: "/blog/serverless-microservices-service-bindings",
	},
	selfHost: {
		label: "Self-host Ploy step by step",
		href: "/blog/self-host-ploy-vercel-alternative",
	},
	fromVercel: {
		label: "Moving from Vercel to Ploy",
		href: "/blog/ploy-vs-vercel",
	},
	fromNetlify: {
		label: "Moving from Netlify to Ploy",
		href: "/blog/ploy-vs-netlify",
	},
	lovable: {
		label: "Hosting a Lovable app on Ploy",
		href: "/blog/ploy-vs-lovable",
	},
} satisfies Record<string, FeatureLink>;

export const featureSeo: Record<string, FeatureSeo> = {
	"auto-deploys": {
		seoTitle: "Deploy from GitHub automatically on every push",
		seoDescription:
			"Git deployments on Ploy: connect a GitHub repository or push to Ploy Git and every push builds and deploys, with a preview URL per branch and one-step rollbacks.",
		answer: {
			question: "How do I deploy from GitHub automatically?",
			text: "Connect the repository to Ploy and add a ploy.yaml that names the build command. From then on every push builds and deploys on its own: the production branch goes live, every other branch gets a preview deployment with its own URL, and any earlier build can be redeployed in one step.",
		},
		howItWorks: [
			{
				title: "Connect a source",
				body: "Install the GitHub App on a repository, or create a Ploy Git repository and add it as a remote. No GitHub account is needed for the second route.",
			},
			{
				title: "Describe the project",
				body: "A ploy.yaml at the project root sets the kind, the build command, the output directory, and the databases, queues, and schedules the app uses.",
			},
			{
				title: "Push",
				body: "Ploy builds the commit, applies database migrations, and deploys. The production branch updates the live URL; other branches get preview URLs.",
			},
			{
				title: "Roll back or roll forward",
				body: "Redeploy any previous deployment from the dashboard. Skew protection keeps clients on the deployment that served their page for 24 hours by default.",
			},
		],
		limits: {
			columns: ["", "Free", "Pro"],
			rows: [
				["Repositories", "3", "Unlimited"],
				["Concurrent deployments", "1", "Higher"],
				["Preview deployments", "Unlimited", "Unlimited"],
				["Custom domains", "Not included", "Included"],
				["Skew protection", "On by default", "On by default"],
			],
			note: SELF_HOST_NOTE,
		},
		faq: [
			{
				question: "Does every branch get a preview deployment?",
				answer:
					"Yes. Every push to a branch other than the production branch creates a deployment with its own URL, on GitHub-connected projects and on Ploy Git repositories. Preview deployments are unlimited on the Free plan.",
			},
			{
				question: "How do I roll back a deployment?",
				answer:
					"Open the deployment you want in the dashboard and redeploy it. The earlier build goes live again in one step, without a new commit or a rebuild of your branch.",
			},
			{
				question: "Can I deploy without GitHub?",
				answer:
					"Yes. Ploy Git is a git repository hosted by Ploy. Add it as a remote and push with any git client, from a laptop, a CI job, or an AI agent, and every push builds and deploys like a GitHub-connected project.",
			},
			{
				question: "Does Ploy support monorepos?",
				answer:
					"Yes. Every ploy.yaml in a repository becomes its own project, and projects in the same repository can share databases and queues by name.",
			},
		],
		guides: [guide.coding, guide.nextjs, guide.vite, guide.tanstack],
		docs: [
			{ label: "Configuration reference", href: "/platform/configuration" },
			{ label: "Monorepos", href: "/platform/monorepos" },
			{ label: "Skew protection", href: "/platform/skew-protection" },
		],
		compare: ["vercel", "netlify", "railway"],
		alternatives: ["vercel", "heroku"],
	},
	workers: {
		seoTitle: "Serverless functions in TypeScript that scale to zero",
		seoDescription:
			"Ploy Workers are serverless functions for APIs, webhooks, and full-stack apps: millisecond starts, scale to zero, standard Web APIs, and databases and queues on env.",
		answer: {
			question: "What is a Ploy worker?",
			text: "A worker is a TypeScript module with a fetch handler that Ploy runs on an isolate-based serverless runtime. It starts in milliseconds, scales to zero between requests, and receives its databases, queues, storage, and sandboxes as typed bindings on env, so there are no servers to size and no connection strings to manage.",
		},
		howItWorks: [
			{
				title: "Write a fetch handler",
				body: "Export an object with fetch(request, env, ctx). Request, Response, and fetch are the standard Web APIs, and ctx.waitUntil() keeps work running after the response is sent.",
			},
			{
				title: "Declare bindings",
				body: "List the databases, queues, state stores, and sandboxes the worker needs in ploy.yaml. Run ploy types to generate their TypeScript types.",
			},
			{
				title: "Push to deploy",
				body: "Every push builds the worker and deploys it. Locally, ploy dev runs the same code against emulated bindings.",
			},
		],
		limits: {
			columns: PLAN_COLUMNS,
			rows: [
				["CPU time per HTTP request", "1 s", "30 s", "5 min"],
				["CPU time at startup, per instance", "5 s", "5 s", "5 s"],
				["Worker bundle size", "63 MiB", "63 MiB", "63 MiB"],
			],
			note: "CPU time counts only the time your code runs; waiting on a fetch or a query is free. Self-hosted installs set their own limits.",
		},
		faq: [
			{
				question: "How long can a serverless function run on Ploy?",
				answer:
					"An HTTP request can use 1 second of CPU time on the Free plan, 30 seconds on Pro, and 5 minutes on Enterprise. Time spent waiting on I/O does not count. Work that needs longer belongs in a queue or a durable workflow, where each step gets its own budget.",
			},
			{
				question: "Do Ploy workers have cold starts?",
				answer:
					"Workers run in isolates that start in milliseconds, so there is no warm pool to keep alive and nothing running when traffic is zero.",
			},
			{
				question: "Which languages do workers support?",
				answer:
					"TypeScript and JavaScript, plus WebAssembly modules bundled with the worker. Ploy does not run arbitrary containers, so services written in Python, Go, or Ruby need a container platform.",
			},
			{
				question: "Can a worker call another worker privately?",
				answer:
					"Yes. A service binding lets one project call another in the same organization inside the platform, without going over the public internet.",
			},
		],
		guides: [guide.backend, guide.start, guide.services, guide.telegram],
		docs: [
			{ label: "Workers", href: "/workers" },
			{ label: "CPU limits", href: "/workers#cpu-limits" },
			{ label: "Service bindings", href: "/workers/service-bindings" },
		],
		compare: ["vercel", "netlify", "render"],
		alternatives: ["vercel", "netlify"],
	},
	"static-sites": {
		seoTitle: "Static site hosting from git with preview URLs",
		seoDescription:
			"Host static sites and single-page apps on Ploy: deploy from git, get a preview URL per branch, add a custom domain, and put an API next to the frontend when you need one.",
		answer: {
			question: "How do I host a static site on Ploy?",
			text: "Add a three-line ploy.yaml with kind: static, the build command, and the output directory, then push. Ploy builds the site, serves the output, and gives every branch its own preview URL. It works with Vite, React, Vue, Svelte, Astro, and any generator that emits a directory of files.",
		},
		howItWorks: [
			{
				title: "Point at the build output",
				body: "kind: static, a build command such as pnpm build, and out: dist are the whole configuration.",
			},
			{
				title: "Push and preview",
				body: "Each push builds the site. Production updates from the main branch; other branches get preview URLs for review.",
			},
			{
				title: "Add a backend later",
				body: "Put a worker entry next to a Vite app to serve an API from the same project, with a database or queue bound in ploy.yaml.",
			},
		],
		limits: {
			columns: ["", "Free", "Pro"],
			rows: [
				["Repositories", "3", "Unlimited"],
				["Preview deployments", "Unlimited", "Unlimited"],
				[
					"Custom domains with automatic certificates",
					"Not included",
					"Included",
				],
			],
			note: SELF_HOST_NOTE,
		},
		faq: [
			{
				question: "Is static site hosting free on Ploy?",
				answer:
					"Self-hosted, yes: there is no licence fee and no limit. On the managed cloud a new account adds a card and gets 7 days of Pro free, then Pro is $10 per month per organization with custom domains. Cancel before the trial ends and nothing is charged; the organization moves to the Free plan, which covers up to 3 repositories.",
			},
			{
				question: "Which frameworks can I deploy as a static site?",
				answer:
					"Anything that builds to a directory of files: Vite, React, Vue, Svelte, Astro, and other static site generators. Next.js and TanStack Start apps that render on the server deploy with their own project kinds.",
			},
			{
				question: "Can a static site have an API?",
				answer:
					"Yes. With the Vite integration a worker ships alongside the frontend in one project, so the single-page app and its API routes deploy together and share preview URLs.",
			},
			{
				question: "How are assets cached?",
				answer:
					"Files with a content hash in their name are cached for a year, images and fonts for an hour, and HTML, scripts, and styles are checked again on every request, so a new release is visible as soon as it is live.",
			},
		],
		guides: [guide.react, guide.vite, guide.fromNetlify],
		docs: [
			{ label: "Vite", href: "/vite" },
			{ label: "Configuration reference", href: "/platform/configuration" },
		],
		compare: ["netlify", "vercel"],
		alternatives: ["netlify", "vercel"],
	},
	database: {
		seoTitle: "Serverless SQLite database hosting, included",
		seoDescription:
			"A serverless database for your Ploy projects: hosted SQLite with migrations applied from git on deploy, a SQL editor, vector search, and nothing to provision.",
		answer: {
			question: "What is a serverless SQLite database?",
			text: "It is a SQLite database the platform hosts and attaches to your app, so there is no server to size and no connection string to manage. On Ploy you declare it with one line of ploy.yaml, query it through a binding on env, and keep its schema in .sql migration files that are applied on every deploy.",
		},
		howItWorks: [
			{
				title: "Declare it",
				body: "Add db: with a binding name and a database name to ploy.yaml. The database is created on the next deploy and persists across deployments.",
			},
			{
				title: "Migrate from git",
				body: "Put .sql files in migrations/. Ploy runs them in filename order on deploy and records what it applied, including Drizzle-generated folders.",
			},
			{
				title: "Query through the binding",
				body: "env.DB exposes prepare, bind, batch, and exec. ploy dev gives you the same database locally.",
			},
			{
				title: "Inspect in the dashboard",
				body: "A SQL editor, a table browser, and query insights show what is stored and which queries are slow.",
			},
		],
		limits: {
			columns: ["Limit", "Default"],
			rows: [
				["SQL text per statement", "100 KB"],
				["Bound parameters per statement", "100"],
				["Statements per batch()", "100"],
				["SQL text per exec() script", "1 MB"],
				["Statements per exec() script", "1,000"],
				["Vector dimensions", "Up to 65,536"],
			],
			note: "Checked in production and in ploy dev, so an oversized query fails the same way locally. Self-hosted installs can change each cap.",
		},
		faq: [
			{
				question: "How do database migrations work on Ploy?",
				answer:
					"Migrations are .sql files in a migrations folder in your repository. On every deploy Ploy runs the ones it has not applied yet, in filename order, and tracks them in a table inside the same database. Nested folders such as the ones Drizzle generates are supported.",
			},
			{
				question: "Is SQLite enough for a production app?",
				answer:
					"For most web apps, yes. The database belongs to your organization and persists across deployments, reads and writes go through a binding rather than a network connection string, and every statement is checked against documented limits before it runs.",
			},
			{
				question: "Can I use an ORM such as Drizzle?",
				answer:
					"Yes. The binding is D1-compatible, with prepare, bind, batch, and exec, so existing Drizzle setups port over unchanged and Drizzle-generated migration folders are applied on deploy.",
			},
			{
				question: "Does the database support vector search?",
				answer:
					"Yes. You can store embeddings with up to 65,536 dimensions and query them with vector distance functions. Search is an exact scan of the rows that match your WHERE clause, so plan for up to about 10,000 rows per partition; approximate nearest-neighbor indexes are not supported.",
			},
		],
		guides: [
			guide.website,
			guide.cheapDatabase,
			guide.database,
			guide.start,
			guide.tanstack,
		],
		docs: [
			{ label: "Databases", href: "/databases" },
			{ label: "Databases in Next.js", href: "/nextjs/database" },
		],
		compare: ["supabase", "firebase", "railway"],
		alternatives: ["supabase", "firebase"],
	},
	queues: {
		seoTitle: "Serverless message queue and task queue with retries",
		seoDescription:
			"Ploy Queues are a message queue service built into every project: send a message from any handler, process it in the background, and get automatic retries.",
		answer: {
			question: "What is a serverless message queue?",
			text: "A message queue holds work until a consumer is ready to process it, so a request can return immediately while the job runs in the background. On Ploy the queue is part of the project: declare it in ploy.yaml, call send() from any handler, and a message handler in the same worker receives each message at least once.",
		},
		howItWorks: [
			{
				title: "Declare a queue",
				body: "Add queue: with a binding name to ploy.yaml. Nothing else is provisioned.",
			},
			{
				title: "Send",
				body: "Call env.TASKS.send(payload) from a request handler, a cron run, or a workflow step. Messages can also be delayed or sent in batches.",
			},
			{
				title: "Process",
				body: "Export a message handler. It receives the payload and the attempt number, and has the same database and storage bindings as the rest of the worker.",
			},
			{
				title: "Retry and inspect",
				body: "A handler that throws is retried with exponential backoff. Every message, its attempts, and its status are visible in the dashboard.",
			},
		],
		limits: {
			columns: PLAN_COLUMNS,
			rows: [
				["CPU time per message", "5 s", "30 s", "5 min"],
				["Messages processed at once, per project", "2", "10", "25"],
			],
			note: "Messages beyond the concurrency limit wait in the queue and are delivered oldest first. Self-hosted installs set their own limits.",
		},
		faq: [
			{
				question: "What delivery guarantee do Ploy Queues give?",
				answer:
					"Messages are durably stored and delivered at least once. A handler should therefore be idempotent: processing the same message twice must be safe.",
			},
			{
				question: "What happens when a message fails?",
				answer:
					"If the handler throws, the message is retried automatically with exponential backoff and the attempt number is passed to the handler. Messages that exhaust their attempts are kept, so you can see the payload and what went wrong.",
			},
			{
				question: "How is a task queue different from a workflow?",
				answer:
					"A queue runs one handler per message and retries the whole handler. A durable workflow splits a job into steps and persists each one, so a failure retries only the step that failed. Use a queue for independent tasks and a workflow when later steps depend on earlier results.",
			},
			{
				question: "Do I need Redis or a separate worker process?",
				answer:
					"No. The queue is a platform service and the consumer is a handler in your worker, so there is no broker to run and no always-on worker process to pay for.",
			},
		],
		guides: [guide.nextjsJobs, guide.jobs, guide.start],
		docs: [
			{ label: "Queues", href: "/queues" },
			{ label: "Queues in Next.js", href: "/nextjs/queues" },
		],
		compare: ["heroku", "render", "netlify"],
		alternatives: ["heroku", "railway"],
	},
	workflows: {
		seoTitle: "Durable workflows: open-source durable execution",
		seoDescription:
			"Durable workflows on Ploy: a workflow engine where each step is persisted as it completes, failed steps retry on their own, and every run is inspectable.",
		answer: {
			question: "What is a durable workflow?",
			text: "A durable workflow is a multi-step job whose progress is saved after every step. If a step throws or the process restarts, the workflow resumes from the last completed step instead of starting over. On Ploy you write steps with step.run() inside a worker, and failed steps are retried three times with exponential backoff by default.",
		},
		howItWorks: [
			{
				title: "Define steps",
				body: "Declare the workflow in ploy.yaml and write its handler with step.run(name, fn). The return value of each step is persisted when it finishes.",
			},
			{
				title: "Trigger it",
				body: "Call trigger(input) on the workflow binding from a request, a queue message, a cron run, or another workflow. You get an execution id back.",
			},
			{
				title: "Let it recover",
				body: "Completed steps are never repeated. A step that throws is retried on its own, and step.sleep() pauses a run until later.",
			},
			{
				title: "Follow the run",
				body: "The dashboard shows every execution step by step, with inputs, outputs, and timings. Status and cancel are available from code.",
			},
		],
		limits: {
			columns: PLAN_COLUMNS,
			rows: [
				["CPU time per step", "15 s", "5 min", "15 min"],
				["Executions running at once, per project", "2", "10", "25"],
				["Default retries per step", "3", "3", "3"],
			],
			note: "Retry count is configurable per workflow. Self-hosted installs set their own limits.",
		},
		faq: [
			{
				question: "What is durable execution?",
				answer:
					"Durable execution means a program's progress survives failures: each completed step is recorded, so after a crash or a deploy the run continues from where it stopped. It replaces hand-written state machines, retry tables, and cron-based recovery jobs.",
			},
			{
				question: "How are failed steps retried?",
				answer:
					"Each step is retried up to 3 times with exponential backoff by default, and you can change the retry count per workflow in ploy.yaml. Only the failed step runs again; the results of earlier steps are reused.",
			},
			{
				question: "Is Ploy's workflow engine open source?",
				answer:
					"Yes. Workflows are part of the Ploy platform, which is open source under AGPLv3, so the same workflow code runs on the managed cloud and on a self-hosted install.",
			},
			{
				question: "Can an AI agent run as a workflow?",
				answer:
					"Yes, and it is the recommended shape for long agent runs. Each model call or tool call becomes a step, so a failure halfway through does not repeat the calls that already succeeded.",
			},
		],
		guides: [guide.agents, guide.jobs, guide.start],
		docs: [
			{ label: "Workflows", href: "/workflows" },
			{ label: "Workflows in Next.js", href: "/nextjs/workflows" },
		],
		compare: ["vercel", "render", "heroku"],
		alternatives: ["vercel", "heroku"],
	},
	cron: {
		seoTitle: "Serverless cron jobs for Node.js and TypeScript",
		seoDescription:
			"Run cron jobs without a server: declare a cron expression in ploy.yaml, down to the second, and Ploy calls your scheduled handler. Durable timers cover one-off delays.",
		answer: {
			question: "How do I run a cron job without a server?",
			text: "Declare the schedule in ploy.yaml under cron: with a name and a cron expression, and export a scheduled handler from your worker. Ploy calls the handler on time, on every plan including Free, with no scheduler process to keep running. Six-field expressions schedule jobs as often as every few seconds.",
		},
		howItWorks: [
			{
				title: "Name the schedule",
				body: 'Each key under cron: is a trigger name and each value an expression, for example DAILY_REPORT: "0 9 * * *".',
			},
			{
				title: "Handle it",
				body: "The scheduled handler receives the expression that fired, so one worker can branch between several jobs.",
			},
			{
				title: "Test locally",
				body: "ploy dev fires schedules on time and shows the run history in the local dashboard.",
			},
			{
				title: "Use timers for one-offs",
				body: "For a reminder in 30 minutes or a renewal next month, set a durable timer from code. Timers survive restarts and fire at least once.",
			},
		],
		limits: {
			columns: PLAN_COLUMNS,
			rows: [
				["CPU time per cron run", "10 s", "5 min", "15 min"],
				["CPU time per timer fire", "5 s", "30 s", "5 min"],
				["Cron triggers running at once, per project", "1", "2", "5"],
				["Shortest schedule", "Seconds", "Seconds", "Seconds"],
			],
			note: "Self-hosted installs set their own limits.",
		},
		faq: [
			{
				question: "How often can a cron job run?",
				answer:
					"As often as every few seconds. Ploy accepts standard five-field cron expressions and a six-field form with a leading seconds field, such as */10 * * * * * for every 10 seconds. The Free plan is not restricted to daily schedules.",
			},
			{
				question:
					"What happens if a run is still going when the next one is due?",
				answer:
					"The next run waits for the current one, and it is skipped if the earlier run is still going more than a minute past the scheduled time. A run can take up to 15 minutes on Free, and 60 minutes on Pro, Enterprise and self-hosted Ploy. After that it is recorded as failed and is not started again. The schedule continues, although the code of that run may still be running.",
			},
			{
				question: "What is the difference between cron and timers?",
				answer:
					"Cron triggers are fixed schedules declared in ploy.yaml. Timers are set from code at runtime, either once at a specific time or on a fixed interval, which suits per-user reminders, delayed notifications, and renewals.",
			},
			{
				question: "Can a cron job run longer than its CPU limit?",
				answer:
					"Trigger a durable workflow from the scheduled handler and split the work into steps. Each step has its own CPU budget and is retried independently.",
			},
		],
		guides: [guide.nextjsJobs, guide.jobs, guide.telegram],
		docs: [
			{ label: "Cron triggers", href: "/workers/cron" },
			{ label: "Timers", href: "/workers/timers" },
			{ label: "Cron in Next.js", href: "/nextjs/cron" },
		],
		compare: ["vercel", "heroku", "render"],
		alternatives: ["heroku", "vercel"],
	},
	storage: {
		seoTitle: "Serverless key-value store and cache for workers",
		seoDescription:
			"Two key-value stores on Ploy: durable State with atomic JSON updates and a fast Cache with TTLs. One line of ploy.yaml each, no servers and no credentials.",
		answer: {
			question: "What is a key-value store used for?",
			text: "A key-value store saves a value under a key and reads it back by that key, which suits settings, counters, sessions, feature flags, and cached results. Ploy has two: State is durable and supports atomic JSON updates, and Cache is a fast, best-effort store with optional expiry. Both are bound to a worker from ploy.yaml.",
		},
		howItWorks: [
			{
				title: "Pick the store",
				body: "Use State for data you cannot lose and Cache for data you can recompute. A worker can bind several of each.",
			},
			{
				title: "Read and write",
				body: "State offers get, put, set, delete, list, and getWithMetadata. Cache offers get and set with an optional ttl in seconds.",
			},
			{
				title: "Update in place",
				body: "State's update() applies $set, $unset, $inc, $push, and $pop as a single atomic write, so concurrent requests cannot overwrite each other.",
			},
		],
		limits: {
			columns: ["", "State", "Cache"],
			rows: [
				["Durability", "Durable", "Best effort"],
				["Expiry", "Optional, per key", "Optional TTL per key"],
				["Atomic JSON updates", "Yes", "No"],
				[
					"Typical use",
					"Counters, documents, flags",
					"Rate limits, computed results",
				],
			],
		},
		faq: [
			{
				question: "What is the difference between State and Cache?",
				answer:
					"State is durable: what you write stays until you delete it. Cache is ephemeral: entries can expire or be evicted, so code should fall back when a value is missing. Use State for counters and user data, and Cache for rate limits, short-lived sessions, and expensive results.",
			},
			{
				question: "How do atomic updates work?",
				answer:
					"update(key, operations) changes a stored JSON value in one write using $set, $unset, $inc, $push, and $pop, with dot notation for nested fields. There is no read-modify-write cycle, so two requests incrementing the same counter both count.",
			},
			{
				question: "Is the API compatible with the KV API I already use?",
				answer:
					"Yes. State implements get, put, delete, getWithMetadata, and list with the same shapes as the KV API you may already know, and adds set() and update().",
			},
		],
		guides: [guide.telegram, guide.start],
		docs: [
			{ label: "State", href: "/workers/state" },
			{ label: "Cache", href: "/workers/cache" },
		],
		compare: ["vercel", "firebase"],
		alternatives: ["firebase"],
	},
	"file-storage": {
		seoTitle: "File storage for uploads, with an S3-style API",
		seoDescription:
			"Object storage attached to your Ploy project: put, get, list, and delete files from a worker, up to 5 GB per object, with no bucket setup and no credentials.",
		answer: {
			question: "How do I store user uploads in a serverless app?",
			text: "Bind a file store in ploy.yaml and call put() with the file and its content type. Ploy File Storage is an object store attached to the project, with an S3-style put, get, list, and delete API, so there is no bucket to create and no access key to rotate. Files can be served straight from a worker.",
		},
		howItWorks: [
			{
				title: "Bind a store",
				body: "Add fs: with a binding name to ploy.yaml. Set max_object_size if you need more than the default.",
			},
			{
				title: "Put and get",
				body: "put(key, value, { contentType }) stores a file; get(key) returns its body and metadata. Keys are paths, so prefixes work like folders.",
			},
			{
				title: "Serve or sign",
				body: "Return file.body from a fetch handler with the right headers, or hand the client a signed URL for direct upload and download.",
			},
		],
		limits: {
			columns: ["Limit", "Value"],
			rows: [
				["Object size", "100 MB by default, up to 5 GB"],
				["Key length", "Up to 1,024 bytes"],
				["Custom metadata per file", "Up to 2 KB"],
				["Keys per delete call", "Up to 1,000"],
			],
		},
		faq: [
			{
				question: "What is the maximum file size?",
				answer:
					"100 MB per object by default. Raise it up to 5 GB per store with max_object_size in ploy.yaml. Uploads above the limit fail, both through the binding and through signed URLs.",
			},
			{
				question: "Do I need an S3 bucket or access keys?",
				answer:
					"No. The store is created for the project and reached through a binding on env, so there are no credentials in your code or environment variables.",
			},
			{
				question: "Can I list and delete files in bulk?",
				answer:
					"Yes. list() returns keys by prefix, and delete() accepts one key or up to 1,000 at once; missing keys are ignored.",
			},
		],
		guides: [guide.nextjs, guide.start],
		docs: [
			{ label: "File storage", href: "/workers/file-storage" },
			{ label: "File storage in Next.js", href: "/nextjs/file-storage" },
		],
		compare: ["supabase", "firebase", "vercel"],
		alternatives: ["supabase", "firebase"],
	},
	sandboxes: {
		seoTitle: "AI agent sandbox: run generated code in isolation",
		seoDescription:
			"Ploy Sandboxes give an AI agent an isolated environment with its own filesystem: run shell commands, clone repositories, and keep a session alive across requests.",
		answer: {
			question: "What is an AI agent sandbox?",
			text: "An agent sandbox is an isolated environment where code an AI model wrote can run without touching your application or its data. A Ploy sandbox has its own filesystem and shell, is addressed by an id, and persists across requests, so a worker can run commands, clone a repository, and come back to the same session later.",
		},
		howItWorks: [
			{
				title: "Bind a sandbox",
				body: "Add sandbox: to ploy.yaml and call env.SANDBOX.get(id). The sandbox is launched lazily on first use.",
			},
			{
				title: "Run commands",
				body: "exec() returns stdout, stderr, and the exit code. execStream() streams output as it is produced.",
			},
			{
				title: "Work with files and repositories",
				body: "Write and read files, list directories, and clone public or private repositories with gitCheckout() without writing credentials to disk.",
			},
			{
				title: "Start long jobs in the background",
				body: "A background process keeps running after the response is sent. Check on it from a later request using the same sandbox id.",
			},
		],
		limits: {
			columns: ["Limit", "Value"],
			rows: [
				["Single command (exec, execStream)", "10 minutes"],
				["Background processes", "Not bound by the command limit"],
				[
					"Injected model token",
					"Valid 1 hour, renewed while the sandbox runs",
				],
			],
		},
		faq: [
			{
				question: "Is it safe to run AI-generated code?",
				answer:
					"Run it in a sandbox rather than in your worker. A sandbox is a separate, isolated environment with its own filesystem and shell, so generated code executes away from the worker that serves your users.",
			},
			{
				question: "How long can a sandbox command run?",
				answer:
					"A single exec() or execStream() call is capped at 10 minutes. For installs, builds, and coding agents that take longer, start a background process, which is not bound by that limit, and read its logs.",
			},
			{
				question: "Does a sandbox keep its files between requests?",
				answer:
					"Yes. Each sandbox is identified by an id and persists across requests. Reuse the id to continue an agent session, or use a new id per task for a clean environment.",
			},
			{
				question: "Can a coding agent inside the sandbox call models?",
				answer:
					"Yes. With ai: true in ploy.yaml the sandbox receives gateway credentials, so an agent can call models without any provider key of its own. The token is valid for one hour and renewed automatically while the sandbox runs.",
			},
		],
		guides: [guide.ai, guide.lovable],
		docs: [
			{ label: "Sandboxes", href: "/sandboxes" },
			{ label: "Agent SDK", href: "/agent-sdk" },
		],
		compare: ["vercel", "railway", "lovable"],
		alternatives: ["vercel"],
	},
	ai: {
		seoTitle: "AI gateway with an OpenAI-compatible API, built in",
		seoDescription:
			"Ploy's built-in AI gateway: add ai: true and call models through env.AI or any OpenAI-compatible SDK, with no provider keys. Open source and self-hostable.",
		answer: {
			question: "What is an AI gateway?",
			text: "An AI gateway is a single endpoint that sits between your code and model providers, handling credentials, routing, and usage tracking. On Ploy it is built into the platform: add ai: true to ploy.yaml and each deployment receives an env.AI binding and an OpenAI-compatible base URL and token, so no provider API keys live in your app.",
		},
		howItWorks: [
			{
				title: "Turn it on",
				body: "ai: true in ploy.yaml injects env.AI plus the PLOY_AI_URL and PLOY_AI_TOKEN variables into the deployment.",
			},
			{
				title: "Call a model",
				body: "env.AI.run(model, inputs) covers the common case in one call, including streaming.",
			},
			{
				title: "Or keep your SDK",
				body: "Point the OpenAI SDK, the Vercel AI SDK, or LangChain at the injected base URL and token and keep your existing code.",
			},
			{
				title: "Share it with agents",
				body: "The same credentials flow into sandboxes, so a coding agent can call models without a key of its own.",
			},
		],
		limits: {
			columns: ["Limit", "Value"],
			rows: [
				["Request body", "JSON, up to 100 MiB"],
				["Attribution keys per request", "Up to 16"],
				["Credentials", "Minted per deployment, managed by Ploy"],
			],
		},
		faq: [
			{
				question: "Is the gateway OpenAI-compatible?",
				answer:
					"Yes. Every deployment with ai: true gets a base URL and a token that work with any OpenAI-compatible client, so existing code changes only its base URL and API key.",
			},
			{
				question: "Which models can I call?",
				answer:
					'The gateway takes a model id on each request, and "auto" lets the gateway choose a model for you. The same id works through env.AI.run() and through an OpenAI-compatible client.',
			},
			{
				question: "Do I need my own provider API keys?",
				answer:
					"No. Tokens are minted per deployment and managed by Ploy, so your code and your agents never carry a long-lived provider secret.",
			},
			{
				question: "Does it work with the Vercel AI SDK and LangChain?",
				answer:
					"Yes. Both accept a custom base URL and key, which you set from PLOY_AI_URL and PLOY_AI_TOKEN. Streaming responses work through either.",
			},
			{
				question: "Can I use the gateway when self-hosting?",
				answer:
					"Yes. The gateway is part of the platform, so a self-hosted install serves it from its own API and deployments receive the same env.AI binding and variables.",
			},
		],
		guides: [guide.agents, guide.mcp, guide.ai, guide.telegram],
		docs: [
			{ label: "AI", href: "/ai" },
			{ label: "Agent SDK", href: "/agent-sdk" },
			{ label: "AI skills for coding agents", href: "/ai-skills" },
		],
		compare: ["vercel", "netlify"],
		alternatives: ["vercel"],
	},
	auth: {
		seoTitle: "User authentication for React and Next.js apps",
		seoDescription:
			"Ploy Auth adds sign-up and sign-in with email, passkeys, Google, Apple, and GitHub in one line of ploy.yaml, with users stored in a database attached to your project.",
		answer: {
			question: "How do I add user authentication to my app?",
			text: "Add auth: with a database binding to ploy.yaml and deploy. Ploy Auth creates the user tables in a SQLite database attached to your project, serves sign-up, sign-in, and session endpoints on your own domain, and ships React components for the forms. Email and password, passkeys, Google, Apple, and GitHub sign-in are toggled per project in the dashboard.",
		},
		howItWorks: [
			{
				title: "Enable it",
				body: "auth: binding: AUTH_DB in ploy.yaml. The schema is created on the next production deploy.",
			},
			{
				title: "Choose sign-in methods",
				body: "Turn email and password, passkeys, and social providers on or off in the dashboard. Changes apply on the next request, with no redeploy.",
			},
			{
				title: "Drop in the forms",
				body: "AuthProvider, SignInForm, and SignUpForm from @meetploy/auth-react render the flows, or call the /_ploy/auth endpoints yourself.",
			},
			{
				title: "Read the user on the server",
				body: "Server-side helpers verify the session and return the user, who is a row in a database attached to your project that you can join against.",
			},
		],
		limits: {
			columns: ["Setting", "Default"],
			rows: [
				[
					"Session lifetime",
					"7 days, extended while active (5 minutes to 90 days)",
				],
				["Maximum session age", "400 days"],
				["Sign-in and sign-up attempts", "30 per 5 minutes per IP"],
				["Password attempts for one email", "10 per 15 minutes"],
			],
			note: "Requests over a limit receive a 429 response with a Retry-After header.",
		},
		faq: [
			{
				question: "Which sign-in methods does Ploy Auth support?",
				answer:
					"Email and password, passkeys, and social sign-in with Google, Apple, and GitHub. Each is toggled per project in the dashboard, and at least one method must stay on.",
			},
			{
				question: "Where is user data stored?",
				answer:
					"In a SQLite database attached to your project. Users are rows you can query and join like any other table, and session tokens are stored only as SHA-256 hashes, so a leaked database does not leak usable sessions.",
			},
			{
				question: "How long do sessions last?",
				answer:
					"Seven days by default, extended while the user stays active, up to a maximum session age of 400 days. The session lifetime can be set anywhere from 5 minutes to 90 days.",
			},
			{
				question: "Is Ploy Auth an alternative to a hosted auth service?",
				answer:
					"Yes, when your app runs on Ploy. It covers sign-up, sign-in, sessions, passkeys, social providers, and React components, and it is included on every plan, with the data in a database attached to your project that you can query yourself.",
			},
		],
		guides: [guide.start, guide.nextjs],
		docs: [
			{ label: "Authentication", href: "/auth" },
			{ label: "Passkeys", href: "/auth/passkeys" },
			{ label: "Social sign-in", href: "/auth/social" },
			{ label: "Sessions", href: "/auth/sessions" },
		],
		compare: ["supabase", "firebase"],
		alternatives: ["supabase", "firebase"],
	},
	"ploy-git": {
		seoTitle: "Deploy without GitHub: git hosting that deploys on push",
		seoDescription:
			"Ploy Git is a git repository hosted by Ploy. Add it as a remote, push from a laptop, CI, or an AI agent, and every push builds and deploys. No GitHub account needed.",
		answer: {
			question: "Can I deploy with git without a GitHub account?",
			text: "Yes. Ploy Git is a git repository hosted by Ploy. Add it as a remote and push with any git client, and every push builds and deploys exactly like a GitHub-connected project: the production branch goes live and other branches get preview URLs. Push credentials are short-lived and minted on demand.",
		},
		howItWorks: [
			{
				title: "Create the repository",
				body: "Create a Ploy Git repository with a project, or switch an existing GitHub project over with its history intact.",
			},
			{
				title: "Get a push URL",
				body: "Mint a URL valid for 1 hour, 24 hours, or 30 days. Ploy does not store it, and the dashboard hides it until you reveal it.",
			},
			{
				title: "Push",
				body: "git push ploy main, or ploy push, which mints a fresh URL for each push so nothing lands in your git config.",
			},
		],
		limits: {
			columns: ["", "Value"],
			rows: [
				["Push URL lifetime", "1 hour, 24 hours, or 30 days"],
				["Who can push", "Owners, admins, and developers"],
				["What deploys", "Branch pushes; tags and branch deletions do not"],
				["Default production branch", "main"],
			],
		},
		faq: [
			{
				question: "Can an AI agent or CI job deploy by pushing?",
				answer:
					"Yes. Any git client works. Give the agent or job a short-lived push URL, or let it run ploy push with an API token, and each push becomes a deployment.",
			},
			{
				question: "How long is a push URL valid?",
				answer:
					"One hour, 24 hours, or 30 days, chosen when you mint it. URLs are created on demand and never stored by Ploy.",
			},
			{
				question: "Can I move a project between GitHub and Ploy Git?",
				answer: "Yes, in either direction, and the project keeps its history.",
			},
		],
		guides: [guide.lovable, guide.vite],
		docs: [
			{ label: "Ploy Git", href: "/platform/ploy-git" },
			{ label: "ploy git and ploy push", href: "/cli/git" },
		],
		compare: ["lovable", "vercel"],
		alternatives: ["vercel"],
	},
	"self-hosting": {
		seoTitle: "Open-source, self-hosted PaaS: run Ploy yourself",
		seoDescription:
			"Self-host Ploy, an open-source serverless platform: the dashboard, builder, runtime, databases, and queues run with Docker on your own servers. AGPLv3, free forever.",
		answer: {
			question: "Can I self-host a platform like Vercel?",
			text: "Yes. Ploy is an open-source serverless platform that you can run entirely on your own infrastructure: the dashboard, API, builder, runtime, databases, queues, and storage. It installs with Docker, has no licence fee and no usage limits, and runs the same code as the managed cloud, so moving between them is not a rewrite.",
		},
		howItWorks: [
			{
				title: "Install",
				body: "An install script sets up Docker and starts Ploy in simple mode, one container, or prod mode, one container per service.",
			},
			{
				title: "Configure",
				body: "Set your domain, a GitHub OAuth App for sign-in, and storage in the .env file.",
			},
			{
				title: "Deploy apps",
				body: "Connect a repository and push. Builds, preview URLs, databases, queues, and cron work as they do on the managed cloud.",
			},
			{
				title: "Operate",
				body: "Update by pulling new images. Code, environment variables, databases, and logs stay on machines you control.",
			},
		],
		limits: {
			columns: ["Requirement", "Minimum"],
			rows: [
				["Docker and Docker Compose", "Latest version"],
				["Memory", "2 GB, 4 GB or more for production"],
				["Disk", "10 GB, more for stored deployments"],
				["Licence", "AGPLv3, no fee"],
				["Usage limits", "None"],
			],
		},
		faq: [
			{
				question: "Is Ploy really open source?",
				answer:
					"Yes. The whole platform is published under AGPLv3 on GitHub: the dashboard, API, builder, runtime, and the database, queue, and workflow services.",
			},
			{
				question: "What do I need to self-host Ploy?",
				answer:
					"A Linux server with Docker and Docker Compose, at least 2 GB of RAM (4 GB or more for production), 10 GB of disk, and a GitHub OAuth App for sign-in. A domain is optional but recommended for production.",
			},
			{
				question: "Does the self-hosted version have every feature?",
				answer:
					"Yes. Self-hosted Ploy has the same features as the managed cloud, including databases, queues, workflows, cron, and auth, with no usage limits.",
			},
			{
				question: "Where can I run it?",
				answer:
					"On bare metal, AWS, GCP, Azure, or anywhere you can run containers.",
			},
		],
		guides: [guide.selfHost, guide.fromVercel],
		docs: [
			{ label: "Self-hosting quickstart", href: "/self-host-quickstart" },
			{ label: "Self-hosting guide", href: "/self-host" },
		],
		compare: ["vercel", "netlify", "railway"],
		alternatives: ["vercel", "railway", "heroku"],
	},
};
