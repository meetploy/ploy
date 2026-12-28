import type { FaqItem } from "@/lib/faq";

/**
 * Date every competitor fact below was last checked against that competitor's
 * own pricing and docs pages. Re-verify each quarter and bump this.
 */
export const COMPARISONS_REVIEWED = "2026-11-18";

export type ComparisonValue = boolean | string;

export interface ComparisonRow {
	title: string;
	description: string;
	ploy: ComparisonValue;
	competitor: ComparisonValue;
}

export interface ComparisonCategory {
	category: string;
	rows: ComparisonRow[];
}

export interface Comparison {
	slug: string;
	competitor: string;
	competitorUrl: string;
	/** One-line description of the competitor used in structured data. */
	competitorDescription: string;
	/** Short positioning line shown under the competitor's name in the table header. */
	competitorLabel: string;
	competitorPrice: string;
	competitorPriceNote: string;
	/** Card copy for the /compare index. */
	summary: string;
	heading: string;
	description: string;
	badges: string[];
	metaTitle: string;
	metaDescription: string;
	/** Optional framing section shown between the hero and the table. */
	angle?: { title: string; paragraphs: string[] };
	categories: ComparisonCategory[];
	reasons: { title: string; body: string }[];
	fit: { ploy: string[]; competitor: string[] };
	faq: FaqItem[];
}

const platformServices = (competitor: {
	databases: ComparisonValue;
	queues: ComparisonValue;
	cron: ComparisonValue;
	workflows: ComparisonValue;
	sandboxes: ComparisonValue;
	ai: ComparisonValue;
	auth: ComparisonValue;
	storage: ComparisonValue;
}): ComparisonCategory => ({
	category: "Built-in platform services",
	rows: [
		{
			title: "Databases",
			description: "SQL storage attached to your project",
			ploy: "SQLite included, migrations from git",
			competitor: competitor.databases,
		},
		{
			title: "Queues",
			description: "Background jobs and async messaging",
			ploy: "Included, retries built in",
			competitor: competitor.queues,
		},
		{
			title: "Cron and timers",
			description: "Run code on a schedule",
			ploy: "Included, down to the second",
			competitor: competitor.cron,
		},
		{
			title: "Durable workflows",
			description: "Multi-step jobs that survive failures",
			ploy: "Included, per-step retries",
			competitor: competitor.workflows,
		},
		{
			title: "State and file storage",
			description: "Key-value state, cache, and object storage",
			ploy: "Included",
			competitor: competitor.storage,
		},
		{
			title: "Sandboxes",
			description: "Isolated environments for untrusted code",
			ploy: "Included",
			competitor: competitor.sandboxes,
		},
		{
			title: "AI gateway",
			description:
				"Model access without provider keys. A price for model usage is not published yet.",
			ploy: "Part of Pro, OpenAI-compatible",
			competitor: competitor.ai,
		},
		{
			title: "Authentication",
			description: "User sign-up, sign-in, and sessions",
			ploy: "Included, stored in your database",
			competitor: competitor.auth,
		},
	],
});

export const comparisons: Comparison[] = [
	{
		slug: "vercel",
		competitor: "Vercel",
		competitorUrl: "https://vercel.com",
		competitorDescription:
			"Proprietary hosted deployment platform for frontend and request/response applications.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "From $0",
		competitorPriceNote: "Hobby plan with limits",
		summary:
			"The open serverless cloud against managed frontend hosting: what is included, what is an add-on, and what you can run yourself.",
		heading: "Ploy vs Vercel",
		description:
			"Ploy is an open-source serverless cloud with databases, queues, cron, durable workflows, sandboxes, and model access built in, and you can run all of it on your own infrastructure. Vercel is a proprietary hosting platform for request/response apps. Here is how they compare.",
		badges: [
			"Open source",
			"Self-hostable",
			"Batteries included",
			"No lock-in",
		],
		metaTitle: "Ploy vs Vercel — open serverless cloud vs managed hosting",
		metaDescription:
			"Compare Ploy and Vercel: Ploy is an open-source serverless cloud with databases, queues, cron, durable workflows, sandboxes, and model access included, self-hostable with no lock-in.",
		categories: [
			{
				category: "Deployment & infrastructure",
				rows: [
					{
						title: "Self-hosting option",
						description: "Deploy on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Vendor lock-in",
						description: "Freedom to migrate",
						ploy: "Same code runs self-hosted",
						competitor: "Platform dependent",
					},
					{
						title: "Runtime",
						description: "Where your code executes",
						ploy: "Isolate-based serverless runtime",
						competitor: "Vercel Functions and Edge Runtime",
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: true,
					},
					{
						title: "Git sources",
						description: "Where your code can live",
						ploy: "GitHub, or Ploy Git with no GitHub account",
						competitor: "GitHub, GitLab, Bitbucket",
					},
				],
			},
			{
				category: "Pricing",
				rows: [
					{
						title: "Free self-hosting",
						description: "Host unlimited projects for free",
						ploy: "Forever free",
						competitor: false,
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "Hobby, non-commercial use",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Pro at $20/month, plus $20 per extra seat",
					},
					{
						title: "Commercial use on the free tier",
						description: "Whether a business can start for free",
						ploy: "Allowed",
						competitor: "Hobby is personal, non-commercial only",
					},
					{
						title: "Bandwidth",
						description: "Free tier data transfer",
						ploy: "Unlimited when self-hosted",
						competitor: "100 GB/month (Hobby)",
					},
				],
			},
			{
				category: "Developer experience",
				rows: [
					{
						title: "Frameworks",
						description: "First-class framework support",
						ploy: "Next.js, Vite, TanStack Start, static sites, workers",
						competitor: "Next.js and most frontend frameworks",
					},
					{
						title: "Custom domains",
						description: "Use your own domain names",
						ploy: "Pro plan",
						competitor: true,
					},
					{
						title: "Environment variables",
						description: "Manage secrets and configuration",
						ploy: true,
						competitor: true,
					},
					{
						title: "Skew protection",
						description: "Clients stay on the deployment that served them",
						ploy: "On by default",
						competitor: "Pro and Enterprise",
					},
					{
						title: "Local development",
						description: "Run the platform's services on your machine",
						ploy: "ploy dev emulates databases, queues, cron, and workflows",
						competitor: "vercel dev",
					},
					{
						title: "API access",
						description: "Programmatic deployment management",
						ploy: "REST API and CLI",
						competitor: "REST API and CLI",
					},
				],
			},
			platformServices({
				databases: "Marketplace add-ons",
				queues: "Vercel Queues (beta)",
				cron: "Cron jobs",
				workflows: "Vercel Workflow",
				storage: "Vercel Blob, marketplace KV",
				sandboxes: "Vercel Sandbox",
				ai: "AI Gateway",
				auth: "Marketplace add-ons",
			}),
		],
		reasons: [
			{
				title: "Everything included",
				body: "Databases, queues, cron, workflows, storage, sandboxes, auth, and AI are part of the platform, not a marketplace.",
			},
			{
				title: "Fully open source",
				body: "The whole platform is AGPLv3, so you can read how every primitive works.",
			},
			{
				title: "Self-host on your terms",
				body: "Run the same code on bare metal or any cloud with no licence fee.",
			},
			{
				title: "No lock-in",
				body: "Move between the managed cloud and your own infrastructure without a rewrite.",
			},
		],
		fit: {
			ploy: [
				"You want a database, queue, cron, and auth without stitching together add-ons.",
				"You are building agents or background-heavy apps, not only request/response pages.",
				"Data residency or procurement means the platform has to run inside your own infrastructure.",
				"You want to deploy without a GitHub account, from a laptop, CI, or an agent.",
			],
			competitor: [
				"You are all-in on Next.js and want the vendor that builds it to host it.",
				"You need Vercel-specific features such as its image optimization or its enterprise network.",
				"Your team already runs its workflow around Vercel's integrations and marketplace.",
			],
		},
		faq: [
			{
				question: "Is Ploy a drop-in replacement for Vercel?",
				answer:
					"For Next.js, Vite, and static projects, moving is usually a matter of connecting the repository and adding a short ploy.yaml. Vercel-specific APIs such as its KV or Blob SDKs map onto Ploy's state and file storage bindings, which you declare in ploy.yaml instead of provisioning in a marketplace.",
			},
			{
				question: "Does Ploy have preview deployments like Vercel?",
				answer:
					"Yes. Every push to a non-production branch gets its own deployment URL, on both GitHub-connected projects and Ploy Git repositories. Preview deployments are unlimited on the free plan.",
			},
			{
				question: "Can I self-host Ploy the way I cannot self-host Vercel?",
				answer:
					"Yes. Ploy is open source under AGPLv3 and the entire platform, including the dashboard, builder, runtime, databases, and queues, runs with Docker on your own infrastructure. There is no licence fee and no usage limit when self-hosting.",
			},
		],
	},
	{
		slug: "netlify",
		competitor: "Netlify",
		competitorUrl: "https://www.netlify.com",
		competitorDescription:
			"Proprietary hosted platform for static sites, frontends, and serverless functions.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "From $0",
		competitorPriceNote: "Free plan with limits",
		summary:
			"Both deploy from git with previews. The difference is what sits behind the frontend: a full backend with databases, queues, and workflows, or functions plus add-ons.",
		heading: "Ploy vs Netlify",
		description:
			"Netlify made git-based deploys and deploy previews the default for frontends. Ploy keeps that workflow and adds the backend: serverless workers with SQLite databases, queues, cron, durable workflows, sandboxes, auth, and model access, all open source and self-hostable.",
		badges: ["Open source", "Self-hostable", "Full backend", "No lock-in"],
		metaTitle: "Ploy vs Netlify — open serverless cloud vs frontend hosting",
		metaDescription:
			"Compare Ploy and Netlify: both deploy from git with previews, but Ploy includes serverless workers, SQLite databases, queues, cron, durable workflows, sandboxes, and auth, and runs on your own infrastructure.",
		categories: [
			{
				category: "Deployment & infrastructure",
				rows: [
					{
						title: "Self-hosting option",
						description: "Deploy on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: "Deploy Previews",
					},
					{
						title: "Git sources",
						description: "Where your code can live",
						ploy: "GitHub, or Ploy Git with no GitHub account",
						competitor: "GitHub, GitLab, Bitbucket, Azure DevOps",
					},
					{
						title: "Serverless compute",
						description: "Where backend code runs",
						ploy: "Isolate-based workers, scale to zero",
						competitor: "Netlify Functions and Edge Functions",
					},
					{
						title: "Long-running work",
						description: "Jobs that outlive a request",
						ploy: "Queues and durable workflows",
						competitor: "Background Functions",
					},
				],
			},
			{
				category: "Pricing",
				rows: [
					{
						title: "Free self-hosting",
						description: "Host unlimited projects for free",
						ploy: "Forever free",
						competitor: false,
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "300 credits/month, projects pause when spent",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Personal $9/month, Pro $20/month",
					},
					{
						title: "Production deploys",
						description: "What a deploy costs",
						ploy: "Not metered",
						competitor: "15 credits each",
					},
					{
						title: "Bandwidth",
						description: "What data transfer costs",
						ploy: "Unlimited when self-hosted",
						competitor: "20 credits per GB",
					},
				],
			},
			{
				category: "Developer experience",
				rows: [
					{
						title: "Frameworks",
						description: "First-class framework support",
						ploy: "Next.js, Vite, TanStack Start, static sites, workers",
						competitor: "Most frontend frameworks",
					},
					{
						title: "Custom domains",
						description: "Use your own domain names",
						ploy: "Pro plan",
						competitor: true,
					},
					{
						title: "Environment variables",
						description: "Manage secrets and configuration",
						ploy: true,
						competitor: true,
					},
					{
						title: "Monorepos",
						description: "Several projects from one repository",
						ploy: "Every ploy.yaml is a project",
						competitor: true,
					},
					{
						title: "Local development",
						description: "Run the platform's services on your machine",
						ploy: "ploy dev emulates databases, queues, cron, and workflows",
						competitor: "netlify dev",
					},
					{
						title: "Config as code",
						description: "Declare the project in the repository",
						ploy: "ploy.yaml",
						competitor: "netlify.toml",
					},
				],
			},
			platformServices({
				databases: "Netlify Database (Postgres)",
				queues: "Bring your own",
				cron: "Scheduled Functions",
				workflows: "Bring your own",
				storage: "Netlify Blobs",
				sandboxes: false,
				ai: "AI Gateway",
				auth: "Via extensions",
			}),
		],
		reasons: [
			{
				title: "The backend is included",
				body: "Databases, queues, cron, workflows, storage, and auth are declared in ploy.yaml, not bolted on afterwards.",
			},
			{
				title: "Same workflow, more room",
				body: "Git push, previews per branch, rollbacks, and environment variables work the way you expect.",
			},
			{
				title: "Open source and self-hostable",
				body: "Run the whole platform on your own infrastructure under AGPLv3 with no usage limits.",
			},
			{
				title: "Built for agents too",
				body: "Durable workflows, sandboxes, and an AI gateway are there when an app grows beyond request/response.",
			},
		],
		fit: {
			ploy: [
				"Your app needs a database, background jobs, or scheduled work and you do not want to run them elsewhere.",
				"You want one platform for the frontend and the backend, including workers that scale to zero.",
				"You need to self-host, or want the option to later without changing your code.",
				"You are shipping AI features or agents and want sandboxes and model access built in.",
			],
			competitor: [
				"You are deploying a static site or Jamstack frontend and the backend lives somewhere else.",
				"Your team relies on Netlify-specific features such as its forms, split testing, or extensions.",
				"You deploy from GitLab, Bitbucket, or Azure DevOps and do not want to add a remote.",
			],
		},
		faq: [
			{
				question: "Can I move a Netlify site to Ploy?",
				answer:
					"Static sites and Vite apps move by connecting the repository and adding a ploy.yaml with the build command and output directory. Netlify Functions become a worker next to the frontend, and scheduled functions become cron triggers in ploy.yaml.",
			},
			{
				question: "Does Ploy have something like Netlify Blobs?",
				answer:
					"Yes. File storage gives every project an S3-style object store with put, get, list, and delete, and state gives you a durable key-value store with atomic JSON updates. Both are declared in ploy.yaml and appear on env in your worker.",
			},
			{
				question: "What about background jobs?",
				answer:
					"Ploy includes queues with automatic retries and durable workflows whose steps are persisted as they complete. On Netlify, long-running work means Background Functions or an external job system.",
			},
		],
	},
	{
		slug: "lovable",
		competitor: "Lovable",
		competitorUrl: "https://lovable.dev",
		competitorDescription:
			"AI app builder that generates full-stack web applications from natural language prompts.",
		competitorLabel: "AI app builder",
		competitorPrice: "From $0",
		competitorPriceNote: "Credit-based plans",
		summary:
			"Lovable builds the app; Ploy runs it. How an AI-generated app gets a real backend, its own database, and infrastructure you control.",
		heading: "Ploy vs Lovable",
		description:
			"Lovable generates an app from a prompt. Ploy is where that app runs in production: a serverless backend with its own SQLite database, queues, cron, auth, and sandboxes, deployed from git, on infrastructure you can own. They are different tools, and they work well together.",
		badges: ["Open source", "Self-hostable", "Real backend", "Your own data"],
		metaTitle: "Ploy vs Lovable — build the app, then run it on your own cloud",
		metaDescription:
			"Lovable generates your app; Ploy runs it. Compare an AI app builder with an open-source serverless cloud that gives generated apps a real backend, a SQLite database, queues, auth, and self-hosting.",
		angle: {
			title: "Different jobs, one workflow",
			paragraphs: [
				"Lovable is an AI builder: you describe an app and it writes the React frontend, wires up a backend, and publishes a preview. Ploy is a serverless cloud: it takes code from a git repository, builds it, and runs it with databases, queues, workflows, cron, auth, and model access attached.",
				"Lovable projects sync to GitHub. Connect that repository to Ploy, or push it to Ploy Git, and every change Lovable makes deploys to a preview URL, while production runs on a platform you can inspect, extend, and self-host. The generated frontend keeps working; the backend gets a real runtime.",
			],
		},
		categories: [
			{
				category: "What each one does",
				rows: [
					{
						title: "Generates your app",
						description: "Write the code from a prompt",
						ploy: "Bring your own code, from any tool",
						competitor: "Yes, chat-driven",
					},
					{
						title: "Runs your app",
						description: "Production hosting",
						ploy: "Serverless runtime, scales to zero",
						competitor: "Lovable hosting",
					},
					{
						title: "Deploys from git",
						description: "Push to deploy with previews",
						ploy: "GitHub or Ploy Git, preview per branch",
						competitor: "GitHub sync",
					},
					{
						title: "Custom domains",
						description: "Use your own domain names",
						ploy: "Pro plan",
						competitor: "Paid plans",
					},
					{
						title: "AI coding support",
						description: "Help for assistants building on the platform",
						ploy: "Agent skills for Claude Code, Cursor, and others",
						competitor: "Built-in agent",
					},
				],
			},
			{
				category: "Backend",
				rows: [
					{
						title: "Database",
						description: "Where application data lives",
						ploy: "SQLite included, migrations from git",
						competitor: "Supabase (Postgres)",
					},
					{
						title: "Server-side code",
						description: "APIs, webhooks, and jobs",
						ploy: "Workers and full-stack frameworks",
						competitor: "Supabase Edge Functions",
					},
					{
						title: "Queues and workflows",
						description: "Background work that survives failures",
						ploy: "Included",
						competitor: "Not built in",
					},
					{
						title: "Cron",
						description: "Run code on a schedule",
						ploy: "Included",
						competitor: "Not built in",
					},
					{
						title: "Authentication",
						description: "User sign-up, sign-in, and sessions",
						ploy: "Included, stored in your database",
						competitor: "Supabase Auth",
					},
					{
						title: "Sandboxes",
						description: "Run generated code in isolation",
						ploy: "Included",
						competitor: false,
					},
					{
						title: "AI gateway",
						description:
							"Model access from your own backend. A price for model usage is not published yet.",
						ploy: "Part of Pro, OpenAI-compatible",
						competitor: "Via integrations",
					},
				],
			},
			{
				category: "Ownership",
				rows: [
					{
						title: "Open source",
						description: "Full access to the platform's source",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Self-hosting",
						description: "Run the platform on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Code ownership",
						description: "Your repository, your history",
						ploy: "Your git repository",
						competitor: "Exportable to GitHub",
					},
					{
						title: "Pricing model",
						description: "How you pay",
						ploy: "7-day trial, Pro at $10/month, self-host free",
						competitor: "Credits per message",
					},
				],
			},
		],
		reasons: [
			{
				title: "A real backend for generated apps",
				body: "Give a Lovable app its own database, queues, cron, and auth without adding a second vendor for each.",
			},
			{
				title: "Keep using your builder",
				body: "Sync to GitHub, connect the repository, and every change deploys to a preview URL.",
			},
			{
				title: "Own the result",
				body: "The platform is open source and self-hostable, so the app you shipped is never trapped in a tool.",
			},
			{
				title: "Grows with the app",
				body: "Durable workflows, sandboxes, and model access are there when a prototype turns into a product.",
			},
		],
		fit: {
			ploy: [
				"You have an app, generated or hand-written, and need to run it with a database and background jobs.",
				"You want the backend on infrastructure you control, with the option to self-host.",
				"You are building agents and need sandboxes, workflows, and model access alongside the app.",
				"You want to deploy from git, with previews and rollbacks, rather than from a builder's publish button.",
			],
			competitor: [
				"You want to go from an idea to a working prototype without writing code.",
				"You are iterating on the UI by chatting and do not need a custom backend yet.",
				"Supabase already hosts your data and you are happy with its hosting.",
			],
		},
		faq: [
			{
				question: "Can I deploy a Lovable app on Ploy?",
				answer:
					"Yes. Lovable projects sync to a GitHub repository. Connect that repository to Ploy, add a ploy.yaml with the Vite build command and output directory, and every push deploys. Keep editing in Lovable; each change lands on a preview URL.",
			},
			{
				question: "Does Ploy generate apps like Lovable?",
				answer:
					"No. Ploy runs apps; it does not write them. It does ship agent skills for Claude Code, Cursor, and other assistants so an AI tool can scaffold a Ploy project with databases, queues, and workflows correctly, and an Agent SDK for building your own agents on the platform.",
			},
			{
				question: "What happens to the Supabase backend?",
				answer:
					"You can keep it and deploy only the frontend to Ploy, or move server-side logic into a worker with a Ploy SQLite database, auth, queues, and cron so the whole app lives on one platform. Which one makes sense depends on how much backend the app has.",
			},
		],
	},
	{
		slug: "railway",
		competitor: "Railway",
		competitorUrl: "https://railway.com",
		competitorDescription:
			"Proprietary hosted platform that runs containers and databases with usage-based pricing.",
		competitorLabel: "Container platform",
		competitorPrice: "From $0",
		competitorPriceNote: "Free plan with $1 monthly credit",
		summary:
			"Serverless workers with the backend built in against containers billed by the second: what each runs, what each costs when idle, and which one you can self-host.",
		heading: "Ploy vs Railway",
		description:
			"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents: TypeScript workers and JavaScript frameworks that scale to zero, with databases, queues, cron, and workflows included. Railway is a proprietary platform that runs any container and bills for the CPU and memory it holds. They overlap for JavaScript apps and differ everywhere else.",
		badges: ["Open source", "Self-hostable", "Scale to zero", "Flat pricing"],
		metaTitle: "Ploy vs Railway: serverless workers vs containers",
		metaDescription:
			"Compare Ploy and Railway: an open-source serverless cloud with built-in databases, queues, and cron against a container platform with usage-based pricing. Includes what Ploy does not run.",
		angle: {
			title: "Workers or containers",
			paragraphs: [
				"Railway deploys containers. Anything that fits in a Docker image runs there, in any language, next to a Postgres, MySQL, Redis, or MongoDB service, and you pay per second for the memory and CPU those containers hold.",
				"Ploy deploys serverless workers and JavaScript frameworks. Nothing runs between requests, and the database, queue, scheduler, and workflow engine are platform services rather than containers you operate. The trade is real: Ploy does not run Python, Go, or Rails services, arbitrary Docker images, or Postgres.",
			],
		},
		categories: [
			{
				category: "Deployment & infrastructure",
				rows: [
					{
						title: "Self-hosting option",
						description: "Deploy on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "What it runs",
						description: "The unit you deploy",
						ploy: "TypeScript workers, Next.js, Vite, TanStack Start, static sites",
						competitor: "Containers in any language, Docker images",
					},
					{
						title: "Long-running containers",
						description: "Arbitrary Docker images and always-on processes",
						ploy: false,
						competitor: true,
					},
					{
						title: "Scale to zero",
						description: "Nothing running when there is no traffic",
						ploy: "By default",
						competitor: "Optional serverless mode",
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: "Preview environments",
					},
					{
						title: "Git sources",
						description: "Where your code can live",
						ploy: "GitHub, or Ploy Git with no GitHub account",
						competitor: "GitHub, Docker images, CLI",
					},
				],
			},
			{
				category: "Pricing",
				rows: [
					{
						title: "Free self-hosting",
						description: "Host unlimited projects for free",
						ploy: "Forever free",
						competitor: false,
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "$1 credit/month after a 30-day trial",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Hobby $5/month, Pro $20/month minimum usage",
					},
					{
						title: "Pricing model",
						description: "What the bill follows",
						ploy: "Flat plan price, limits by plan",
						competitor: "Per-second vCPU and memory",
					},
				],
			},
			platformServices({
				databases: "Postgres, MySQL, Redis, MongoDB services",
				queues: "Bring your own",
				cron: "Cron jobs",
				workflows: "Bring your own",
				storage: "Storage buckets and volumes",
				sandboxes: "Sandboxes",
				ai: "Bring your own",
				auth: "Bring your own",
			}),
		],
		reasons: [
			{
				title: "Nothing runs when idle",
				body: "Workers scale to zero, so a quiet app is not holding memory you pay for.",
			},
			{
				title: "The backend is a platform service",
				body: "Queues, cron, durable workflows, and auth are declared in ploy.yaml instead of deployed as extra containers.",
			},
			{
				title: "Open source and self-hostable",
				body: "Run the whole platform on your own servers under AGPLv3, with no licence fee.",
			},
			{
				title: "Flat plan pricing",
				body: "Pro is $10 per month per organization, not a meter on CPU and memory.",
			},
		],
		fit: {
			ploy: [
				"Your app is TypeScript or JavaScript: an API, a Next.js or Vite app, or an agent.",
				"Traffic is uneven and you do not want to pay for idle containers.",
				"You want queues, cron, workflows, and auth without running them yourself.",
				"You need the option to self-host the platform.",
			],
			competitor: [
				"Your backend is Python, Go, Ruby, Rust, or anything else that ships as a container.",
				"You need Postgres, MySQL, Redis, or MongoDB running next to the app.",
				"You run long-lived processes such as WebSocket servers or workers that never stop.",
			],
		},
		faq: [
			{
				question: "Can Ploy run a Docker container like Railway?",
				answer:
					"No. Ploy runs TypeScript workers, Next.js, Vite, and TanStack Start apps, and static sites. It does not run arbitrary Docker images or long-lived containers, so a service that needs one should stay on a container platform such as Railway.",
			},
			{
				question: "Is Ploy cheaper than Railway?",
				answer:
					"It depends on the workload. Railway bills per second for the vCPU and memory a container holds, $20 per vCPU and $10 per GB per month, whether or not it is serving traffic. Ploy's Pro plan is a flat $10 per month per organization and workers scale to zero, which favors apps with uneven traffic.",
			},
			{
				question: "Can I use Postgres with Ploy?",
				answer:
					"Ploy's built-in databases are SQLite. An app that depends on Postgres can keep its database on another provider and call it from a worker, or stay on a platform that runs Postgres as a service.",
			},
		],
	},
	{
		slug: "render",
		competitor: "Render",
		competitorUrl: "https://render.com",
		competitorDescription:
			"Proprietary hosted cloud for web services, background workers, cron jobs, and managed databases.",
		competitorLabel: "Managed cloud",
		competitorPrice: "From $0",
		competitorPriceNote: "Hobby workspace plus compute",
		summary:
			"A serverless platform with the backend included against per-instance services: scale to zero, pricing, and what each one runs.",
		heading: "Ploy vs Render",
		description:
			"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents, where a TypeScript app and its database, queue, and schedules deploy from one ploy.yaml and scale to zero. Render is a proprietary cloud where each web service, worker, cron job, and database is its own instance with its own monthly price.",
		badges: [
			"Open source",
			"Self-hostable",
			"Scale to zero",
			"One config file",
		],
		metaTitle: "Ploy vs Render: serverless cloud vs managed services",
		metaDescription:
			"Compare Ploy and Render: open-source serverless workers with built-in SQLite, queues, and cron against managed web services and Postgres priced per instance.",
		angle: {
			title: "One project or several services",
			paragraphs: [
				"On Render an app is a set of services: a web service, perhaps a background worker, a cron job, a Postgres database, and a key-value store, each sized and billed separately. That model runs any language and any container.",
				"On Ploy the same app is one project. The fetch handler, the queue consumer, the scheduled handler, and the workflow live in one worker, and the database and storage are bindings. It only works for TypeScript and JavaScript, which is the honest limit of the comparison.",
			],
		},
		categories: [
			{
				category: "Deployment & infrastructure",
				rows: [
					{
						title: "Self-hosting option",
						description: "Deploy on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "What it runs",
						description: "The unit you deploy",
						ploy: "TypeScript workers, Next.js, Vite, TanStack Start, static sites",
						competitor: "Node, Python, Go, Rust, Ruby, Elixir, Docker",
					},
					{
						title: "Long-running containers",
						description: "Arbitrary Docker images and always-on processes",
						ploy: false,
						competitor: true,
					},
					{
						title: "Scale to zero",
						description: "Nothing running when there is no traffic",
						ploy: "By default",
						competitor: "Free web services only, after 15 minutes idle",
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: "Single-service on Hobby, full-stack on Pro",
					},
					{
						title: "Git sources",
						description: "Where your code can live",
						ploy: "GitHub, or Ploy Git with no GitHub account",
						competitor: "Git providers and Docker images",
					},
				],
			},
			{
				category: "Pricing",
				rows: [
					{
						title: "Free self-hosting",
						description: "Host unlimited projects for free",
						ploy: "Forever free",
						competitor: false,
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "Free web services, 750 instance hours/month",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Pro workspace $25/month plus compute",
					},
					{
						title: "Pricing model",
						description: "What the bill follows",
						ploy: "Flat plan price, limits by plan",
						competitor: "Monthly price per instance",
					},
				],
			},
			platformServices({
				databases: "Managed Postgres, from $6/month",
				queues: "Background workers, bring your own queue",
				cron: "Cron jobs, billed per minute",
				workflows: "Render Workflows",
				storage: "Key Value store, persistent disks",
				sandboxes: "Sandboxes (beta)",
				ai: "Bring your own",
				auth: "Bring your own",
			}),
		],
		reasons: [
			{
				title: "No instance to size",
				body: "Workers start in milliseconds and scale to zero, so there is no plan to pick per service.",
			},
			{
				title: "Background work without a worker service",
				body: "Queues, cron, and workflows run in the same project instead of on separately billed instances.",
			},
			{
				title: "Open source and self-hostable",
				body: "The whole platform is AGPLv3 and runs on your own servers.",
			},
			{
				title: "No minute-long wake-up",
				body: "A worker with no traffic starts again without booting a server rather than spinning up a stopped instance.",
			},
		],
		fit: {
			ploy: [
				"Your app is TypeScript or JavaScript and can run serverless.",
				"You want one config file for the app, its database, its queue, and its schedules.",
				"You want to self-host, or keep that option open.",
				"You are building agents and want sandboxes, workflows, and model access together.",
			],
			competitor: [
				"Your services are written in Python, Go, Ruby, Rust, or Elixir, or ship as Docker images.",
				"You need managed Postgres with point-in-time recovery.",
				"You want always-on instances with a fixed, predictable monthly price.",
			],
		},
		faq: [
			{
				question: "Does Ploy have a free tier like Render?",
				answer:
					"Not in the same way. Render lets you start on free web services. Ploy's managed cloud asks for a card at sign-up and starts with 7 free days of Pro; an organization that cancels moves to the Free plan, and self-hosting is free. Render's free web services spin down after 15 minutes without traffic and take about a minute to start again; Ploy workers scale to zero and start again without booting a server.",
			},
			{
				question: "Can Ploy replace Render background workers and cron jobs?",
				answer:
					"For TypeScript workloads, yes. A queue consumer, a scheduled handler, and durable workflows run inside the same Ploy project, so there is no separate worker or cron service to deploy and pay for.",
			},
			{
				question: "Does Ploy offer managed Postgres?",
				answer:
					"No. Ploy's databases are SQLite, one or more per project, with migrations applied from git. If you need Postgres, Render's managed Postgres is the better fit.",
			},
		],
	},
	{
		slug: "heroku",
		competitor: "Heroku",
		competitorUrl: "https://www.heroku.com",
		competitorDescription:
			"Proprietary platform as a service that runs apps in dynos with data services sold as add-ons.",
		competitorLabel: "Platform as a service",
		competitorPrice: "From $5",
		competitorPriceNote: "Eco dynos, no free plan",
		summary:
			"Built-in databases, queues, and cron against dynos and add-ons: what is included, what is extra, and what each platform can run.",
		heading: "Ploy vs Heroku",
		description:
			"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents, with databases, queues, cron, and durable workflows included in every project. Heroku runs apps in dynos and sells the database, key-value store, and scheduler as add-ons. Both deploy on git push; they differ in what is included and in which languages they run.",
		badges: [
			"Open source",
			"Self-hostable",
			"7-day trial",
			"Batteries included",
		],
		metaTitle: "Ploy vs Heroku: built-in services vs dynos and add-ons",
		metaDescription:
			"Compare Ploy and Heroku: an open-source serverless cloud with databases, queues, and cron included against dynos plus add-ons. Covers pricing and what Ploy does not run.",
		angle: {
			title: "Included or added on",
			paragraphs: [
				"Heroku made git push the way to deploy. An app is a set of dynos, and almost everything else, Postgres, a key-value store, a scheduler, is an add-on with its own plan.",
				"Ploy keeps the git push and folds those services into the platform. The limit is language: Heroku's buildpacks run Ruby, Python, Java, PHP, Go, and Node.js, while Ploy runs TypeScript and JavaScript only.",
			],
		},
		categories: [
			{
				category: "Deployment & infrastructure",
				rows: [
					{
						title: "Self-hosting option",
						description: "Deploy on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "What it runs",
						description: "The unit you deploy",
						ploy: "TypeScript workers, Next.js, Vite, TanStack Start, static sites",
						competitor: "Dynos via buildpacks or Docker, most languages",
					},
					{
						title: "Long-running containers",
						description: "Arbitrary Docker images and always-on processes",
						ploy: false,
						competitor: true,
					},
					{
						title: "Scale to zero",
						description: "Nothing running when there is no traffic",
						ploy: "By default",
						competitor: "Eco dynos sleep after 30 minutes idle",
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: "Review Apps",
					},
					{
						title: "Git sources",
						description: "Where your code can live",
						ploy: "GitHub, or Ploy Git with no GitHub account",
						competitor: "Heroku Git, GitHub",
					},
				],
			},
			{
				category: "Pricing",
				rows: [
					{
						title: "Free self-hosting",
						description: "Host unlimited projects for free",
						ploy: "Forever free",
						competitor: false,
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "None",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Eco $5/month, Basic dyno $7/month",
					},
					{
						title: "Pricing model",
						description: "What the bill follows",
						ploy: "Flat plan price, limits by plan",
						competitor: "Per dyno, plus add-ons",
					},
				],
			},
			platformServices({
				databases: "Heroku Postgres add-on, from $5/month",
				queues: "Worker dynos plus an add-on",
				cron: "Scheduler add-on",
				workflows: "Bring your own",
				storage: "Key-Value Store add-on, from $3/month",
				sandboxes: false,
				ai: "Managed inference add-on",
				auth: "Add-ons",
			}),
		],
		reasons: [
			{
				title: "One flat price",
				body: "Pro is $10 per month per organization after a 7-day trial, with the database, queue, and scheduler included. Self-hosting costs nothing.",
			},
			{
				title: "No add-ons to assemble",
				body: "The database, queue, scheduler, and workflow engine are part of every project.",
			},
			{
				title: "No worker dyno",
				body: "Background work runs in queue and workflow handlers that scale to zero.",
			},
			{
				title: "Open source",
				body: "Read the code and run the whole platform on your own infrastructure.",
			},
		],
		fit: {
			ploy: [
				"Your app is Node.js or TypeScript and can run as a serverless worker or a supported framework.",
				"You want the database, jobs, and schedules included rather than billed as add-ons.",
				"You want one flat price per organization or the option to self-host.",
			],
			competitor: [
				"Your app is Rails, Django, Spring, Laravel, or another stack that needs a long-running process.",
				"You depend on Heroku Postgres or a specific add-on.",
				"Your team's release process is built around Heroku Pipelines.",
			],
		},
		faq: [
			{
				question: "Can I move a Heroku app to Ploy?",
				answer:
					"A Node.js or TypeScript app can move if it fits a serverless worker or is a Next.js, Vite, or TanStack Start app. Apps in Ruby, Python, Java, PHP, or Go, or apps that need an always-on process, are not a fit; a container platform is the right destination for those.",
			},
			{
				question: "What replaces Heroku Scheduler and worker dynos on Ploy?",
				answer:
					"Cron triggers declared in ploy.yaml replace the scheduler, and queues and durable workflows replace worker dynos. They run in the same project as the web handler and cost nothing while idle.",
			},
			{
				question: "Does Ploy have a free tier?",
				answer:
					"Self-hosting the open-source platform is free with no usage limits. The managed cloud starts with a 7-day free trial of Pro: you add a card at sign-up, and if you cancel before the trial ends nothing is charged and the organization moves to the Free plan, which covers up to 3 repositories.",
			},
		],
	},
	{
		slug: "supabase",
		competitor: "Supabase",
		competitorUrl: "https://supabase.com",
		competitorDescription:
			"Open-source backend platform built on Postgres with auth, storage, edge functions, and realtime.",
		competitorLabel: "Postgres backend",
		competitorPrice: "From $0",
		competitorPriceNote: "2 free projects, Pro from $25/month",
		summary:
			"A serverless cloud that hosts the app and its backend against a Postgres backend platform: SQLite or Postgres, and whether you need a second host.",
		heading: "Ploy vs Supabase",
		description:
			"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents: it hosts the app and gives it a SQLite database, auth, file storage, queues, and cron. Supabase is an open-source backend built on Postgres that you pair with a separate host for the app. Both are open source and self-hostable; they solve overlapping but different problems.",
		badges: [
			"Open source",
			"Self-hostable",
			"App hosting included",
			"No pausing",
		],
		metaTitle: "Ploy vs Supabase: serverless cloud vs Postgres backend",
		metaDescription:
			"Compare Ploy and Supabase: an open-source serverless cloud that hosts your app with SQLite, auth, and queues against a Postgres backend platform. Honest about SQLite vs Postgres.",
		angle: {
			title: "A platform or a backend",
			paragraphs: [
				"Supabase gives an app a Postgres database, auth, storage, and edge functions behind an API. The frontend and its deploy pipeline live somewhere else, usually on a frontend host.",
				"Ploy hosts the whole app: the frontend, the server-side code, and the data, from one git push. Its database is SQLite, not Postgres, so row-level security policies, Postgres extensions, and realtime subscriptions are not part of it. Many teams use both: Supabase for data, Ploy to run the app.",
			],
		},
		categories: [
			{
				category: "What each one does",
				rows: [
					{
						title: "Hosts your app",
						description: "Frontend and server-side rendering",
						ploy: "Next.js, Vite, TanStack Start, static sites",
						competitor: "Not included",
					},
					{
						title: "Server-side code",
						description: "APIs, webhooks, and jobs",
						ploy: "Workers and full-stack frameworks",
						competitor: "Edge Functions",
					},
					{
						title: "Deploys from git",
						description: "Push to deploy with previews",
						ploy: "GitHub or Ploy Git, preview per branch",
						competitor: "Branching on Pro and above",
					},
					{
						title: "Database",
						description: "Where application data lives",
						ploy: "SQLite included, migrations from git",
						competitor: "Postgres",
					},
					{
						title: "Realtime subscriptions",
						description: "Push database changes to clients",
						ploy: "Not built in",
						competitor: true,
					},
					{
						title: "Vector search",
						description: "Store and query embeddings",
						ploy: "Built into the database",
						competitor: "Vector module",
					},
				],
			},
			{
				category: "Ownership & pricing",
				rows: [
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: true,
					},
					{
						title: "Self-hosting",
						description: "Run it on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: "Docker setup",
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "2 projects, paused after 1 week idle",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Pro from $25/month",
					},
				],
			},
			platformServices({
				databases: "Postgres",
				queues: "Supabase Queues",
				cron: "Supabase Cron",
				workflows: "Bring your own",
				storage: "Supabase Storage",
				sandboxes: "Private alpha",
				ai: "Bring your own",
				auth: "Supabase Auth",
			}),
		],
		reasons: [
			{
				title: "One platform for app and backend",
				body: "The frontend, API, database, auth, and jobs deploy together, with a preview of all of them per branch.",
			},
			{
				title: "No paused projects",
				body: "Apps scale to zero between requests and answer the next one, rather than being paused after a week.",
			},
			{
				title: "Background work included",
				body: "Queues, cron, and durable workflows are part of the runtime your code already runs in.",
			},
			{
				title: "Built for agents",
				body: "Sandboxes and an AI gateway sit next to the database and auth.",
			},
		],
		fit: {
			ploy: [
				"You want hosting and backend in one place, deployed from git.",
				"SQLite covers your data model and you value migrations that live in the repository and run on deploy.",
				"You need queues, cron, workflows, or sandboxes alongside auth and storage.",
			],
			competitor: [
				"You need Postgres: row-level security, extensions, or an existing schema.",
				"You need realtime subscriptions on database changes.",
				"Your app is mobile-first and talks to the backend directly through client SDKs.",
			],
		},
		faq: [
			{
				question: "Is Ploy a Supabase alternative?",
				answer:
					"Partly. Ploy covers a database, auth, file storage, and server-side code, and adds app hosting, queues, cron, and workflows. It uses SQLite rather than Postgres, so it replaces Supabase only when you do not need Postgres-specific features or realtime subscriptions.",
			},
			{
				question: "Can I use Supabase with Ploy?",
				answer:
					"Yes. Host the app on Ploy and call Supabase from a worker or from your framework's server code with the Supabase client. Store the keys as environment variables in the Ploy dashboard.",
			},
			{
				question: "Does Ploy pause inactive projects?",
				answer:
					"No. Ploy apps scale to zero when idle and start again on the next request. Supabase pauses Free plan projects after one week of inactivity.",
			},
		],
	},
	{
		slug: "firebase",
		competitor: "Firebase",
		competitorUrl: "https://firebase.google.com",
		competitorDescription:
			"Google's proprietary app development platform with Firestore, authentication, hosting, and mobile services.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "From $0",
		competitorPriceNote: "Spark plan with daily quotas",
		summary:
			"Open source and SQL against proprietary and document-based: where a web app's backend should live, and what Firebase still does best.",
		heading: "Ploy vs Firebase",
		description:
			"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents, with SQL databases, auth, file storage, and background jobs you can also run on your own servers. Firebase is Google's proprietary platform built around a document database and mobile SDKs. For web apps they overlap; for native mobile apps Firebase goes further.",
		badges: ["Open source", "Self-hostable", "SQL", "No per-read billing"],
		metaTitle: "Ploy vs Firebase: open-source SQL vs Google's platform",
		metaDescription:
			"Compare Ploy and Firebase: an open-source, self-hostable serverless cloud with SQL databases and built-in jobs against Google's proprietary document-database platform.",
		categories: [
			{
				category: "What each one does",
				rows: [
					{
						title: "Web app hosting",
						description: "Frontend and server-side rendering",
						ploy: "Next.js, Vite, TanStack Start, static sites",
						competitor: "Hosting and App Hosting",
					},
					{
						title: "Server-side code",
						description: "APIs, webhooks, and jobs",
						ploy: "Workers, on every plan",
						competitor: "Cloud Functions, Blaze plan only",
					},
					{
						title: "Database",
						description: "Where application data lives",
						ploy: "SQLite, SQL with migrations from git",
						competitor: "Firestore documents, Realtime Database",
					},
					{
						title: "Realtime sync and offline",
						description: "Client SDKs that sync data",
						ploy: "Not built in",
						competitor: true,
					},
					{
						title: "Native mobile SDKs and push messaging",
						description: "iOS and Android services",
						ploy: false,
						competitor: true,
					},
				],
			},
			{
				category: "Ownership & pricing",
				rows: [
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Self-hosting",
						description: "Run it on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Free managed tier",
						description: "What the free plan includes",
						ploy: "Free plan after a 7-day Pro trial (card needed)",
						competitor: "Spark: 50K reads and 20K writes per day",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Blaze, pay as you go",
					},
					{
						title: "Pricing model",
						description: "What the bill follows",
						ploy: "Flat plan price, limits by plan",
						competitor: "Per read, write, and GB",
					},
				],
			},
			platformServices({
				databases: "Firestore, Realtime Database",
				queues: "Via Google Cloud",
				cron: "Scheduled functions",
				workflows: "Via Google Cloud",
				storage: "Cloud Storage",
				sandboxes: false,
				ai: "Firebase AI Logic",
				auth: "Firebase Authentication",
			}),
		],
		reasons: [
			{
				title: "Open source, no lock-in",
				body: "The platform is AGPLv3 and your data is SQL you can export, not a proprietary document store.",
			},
			{
				title: "Server code at a flat price",
				body: "Workers, queues, and cron run on every Ploy plan; Cloud Functions need the pay-as-you-go Blaze plan.",
			},
			{
				title: "A bill that does not follow reads",
				body: "Plans are flat, so an inefficient query does not turn into a per-read charge.",
			},
			{
				title: "Self-host when you need to",
				body: "Run everything on your own infrastructure for data residency or cost.",
			},
		],
		fit: {
			ploy: [
				"You are building a web app and want relational data with SQL and migrations.",
				"You want an open-source platform you can self-host.",
				"You need background jobs, schedules, and workflows without wiring up a second cloud.",
			],
			competitor: [
				"You are building a native iOS or Android app and want SDKs, push messaging, and crash reporting.",
				"You rely on realtime sync with offline support in the client.",
				"Your stack already lives in Google Cloud.",
			],
		},
		faq: [
			{
				question: "Is Ploy an open-source alternative to Firebase?",
				answer:
					"For web apps, yes. Ploy is open source under AGPLv3 and provides hosting, server-side workers, SQLite databases, auth, and file storage, all self-hostable. It does not provide native mobile SDKs, push messaging, or realtime sync, which are Firebase's strengths.",
			},
			{
				question: "How is Ploy's database different from Firestore?",
				answer:
					"Ploy's databases are SQLite: relational tables queried with SQL, with schema changes kept as migration files in git. Firestore is a document database queried through its SDK and billed per document read, write, and delete.",
			},
			{
				question: "Can I run server-side code for free?",
				answer:
					"On Ploy, yes when you self-host, and on the managed cloud during the 7-day Pro trial and on the Free plan an organization moves to after cancelling it, within that plan's CPU limits. Signing up needs a card. On Firebase, Cloud Functions are not available on the free Spark plan and require Blaze, which also needs a billing account.",
			},
		],
	},
];

export const comparisonBySlug: Record<string, Comparison> = Object.fromEntries(
	comparisons.map((comparison) => [comparison.slug, comparison]),
);
