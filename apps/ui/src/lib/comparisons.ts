import type { FaqItem } from "@/lib/faq";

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
			ploy: "SQLite per project, migrations from git",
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
			description: "Model access without provider keys",
			ploy: "Included, OpenAI-compatible",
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
						ploy: "3 repositories, unlimited previews",
						competitor: "Hobby, non-commercial use",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Pro at $20/month per member",
					},
					{
						title: "Build minutes",
						description: "Free tier build time",
						ploy: "Unlimited when self-hosted",
						competitor: "6,000 min/month (Hobby)",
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
						competitor: "Background Functions (Pro)",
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
						ploy: "3 repositories, unlimited previews",
						competitor: "Free plan with monthly limits",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Pro, billed per member",
					},
					{
						title: "Build minutes",
						description: "Free tier build time",
						ploy: "Unlimited when self-hosted",
						competitor: "300 min/month (Free)",
					},
					{
						title: "Bandwidth",
						description: "Free tier data transfer",
						ploy: "Unlimited when self-hosted",
						competitor: "100 GB/month (Free)",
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
				databases: "Netlify DB (beta, Postgres)",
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
					"Ploy includes queues with automatic retries and durable workflows whose steps are persisted as they complete. On Netlify, long-running work means Background Functions on a paid plan or an external job system.",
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
						ploy: "SQLite per project, migrations from git",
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
						description: "Model access from your own backend",
						ploy: "Included, OpenAI-compatible",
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
						ploy: "Free tier, Pro at $10/month, self-host free",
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
		slug: "render",
		competitor: "Render",
		competitorUrl: "https://render.com",
		competitorDescription:
			"Proprietary hosted cloud for web services, background workers, cron jobs, and managed Postgres and Key Value.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "From $0",
		competitorPriceNote: "Workspace plan plus compute",
		summary:
			"Render runs services on instances you size and pay for while they run. Ploy runs workers that scale to zero, with queues, workflows, and auth built in, and you can self-host it.",
		heading: "Ploy vs Render",
		description:
			"Render is a hosted cloud for long-running web services, background workers, and managed Postgres, billed per instance. Ploy is an open-source serverless cloud: workers that scale to zero, with SQLite databases, queues, cron, durable workflows, sandboxes, auth, and model access built in, on our cloud or your own infrastructure.",
		badges: [
			"Open source",
			"Self-hostable",
			"Scales to zero",
			"Batteries included",
		],
		metaTitle: "Ploy vs Render — open serverless cloud vs managed services",
		metaDescription:
			"Compare Ploy and Render: Render runs instance-based services and managed Postgres; Ploy is an open-source serverless cloud with workers, SQLite databases, queues, cron, workflows, and auth included, self-hostable.",
		angle: {
			title: "Instances you size, or workers that scale",
			paragraphs: [
				"On Render you pick an instance type for each web service, worker, and database, and pay for it while it runs. That model fits long-running servers in any language: a Django app, a Go API, a Rails monolith with Sidekiq, packaged natively or as a Docker image.",
				"Ploy runs JavaScript and TypeScript workers and full-stack frameworks that scale with traffic and down to zero when idle. Instead of provisioning a separate service for each piece of backend, you declare a database, a queue, cron triggers, or a workflow in ploy.yaml and they arrive on env in your worker. If your stack is TypeScript, there is less to size and less to run; if it is a Python or Ruby server, Render is the more natural fit.",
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
						title: "Compute model",
						description: "How your code is run and billed",
						ploy: "Isolate-based workers, scale to zero",
						competitor: "Instances you size, billed while running",
					},
					{
						title: "Languages",
						description: "What you can deploy",
						ploy: "JavaScript and TypeScript",
						competitor: "Native runtimes and Docker images",
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: "Full-stack previews on Pro",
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
						ploy: "3 repositories, unlimited previews",
						competitor: "Free instances that spin down when idle",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Pro at $25/month, plus compute",
					},
					{
						title: "Build minutes",
						description: "Free tier build time",
						ploy: "Unlimited when self-hosted",
						competitor: "500 min/month (Hobby)",
					},
					{
						title: "Bandwidth",
						description: "Free tier data transfer",
						ploy: "Unlimited when self-hosted",
						competitor: "5 GB/month (Hobby)",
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
						competitor: "Web services and static sites",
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
						title: "Background work",
						description: "Jobs that outlive a request",
						ploy: "Queues and durable workflows",
						competitor: "Background Workers, Render Workflows",
					},
					{
						title: "Monorepos",
						description: "Several projects from one repository",
						ploy: "Every ploy.yaml is a project",
						competitor: true,
					},
					{
						title: "Config as code",
						description: "Declare the project in the repository",
						ploy: "ploy.yaml",
						competitor: "render.yaml Blueprints",
					},
				],
			},
			platformServices({
				databases: "Render Postgres",
				queues: "Key Value plus a background worker",
				cron: "Cron Jobs",
				workflows: "Render Workflows",
				storage: "Key Value, persistent disks",
				sandboxes: "Sandboxes (early access)",
				ai: "Bring your own provider",
				auth: "Bring your own",
			}),
		],
		reasons: [
			{
				title: "Nothing to size",
				body: "Workers scale with traffic and down to zero, so there is no instance type to pick for each service.",
			},
			{
				title: "The backend is declared, not provisioned",
				body: "Databases, queues, cron, workflows, storage, and auth come from ploy.yaml instead of a separate service each.",
			},
			{
				title: "Open source and self-hostable",
				body: "Run the platform on your own infrastructure under AGPLv3 with no licence fee.",
			},
			{
				title: "Built for agents",
				body: "Sandboxes, durable workflows, and an OpenAI-compatible AI gateway are part of the platform.",
			},
		],
		fit: {
			ploy: [
				"Your app is TypeScript and you would rather not pay for instances that sit idle.",
				"You want queues, workflows, cron, and auth without running a worker process and a Redis for each.",
				"You need to self-host, or want the option to later without changing your code.",
				"You are building agents and want sandboxes and model access next to the app.",
			],
			competitor: [
				"Your backend is a long-running server in Python, Ruby, Go, Elixir, or a custom Docker image.",
				"You need managed Postgres with point-in-time recovery or a Redis-compatible store.",
				"You deploy from GitLab or Bitbucket, or rely on persistent disks and private services.",
			],
		},
		faq: [
			{
				question: "Can I move a Render app to Ploy?",
				answer:
					"If it is a Node.js or TypeScript app, usually yes: connect the repository and add a ploy.yaml with the build command. Background workers become queue consumers or durable workflows, and Render Cron Jobs become cron triggers in ploy.yaml. Servers in other languages, or anything that depends on a persistent disk, are a better fit for Render.",
			},
			{
				question: "Does Ploy have a free tier that spins down like Render's?",
				answer:
					"Ploy workers scale to zero, so an idle project is not holding an instance. The free managed plan covers up to 3 repositories with unlimited preview deployments, and self-hosting is free with no usage limits.",
			},
			{
				question: "Does Ploy offer Postgres?",
				answer:
					"Ploy databases are SQLite, one per project, with migrations from your repository applied automatically. If your app needs Postgres-specific features, you can keep a managed Postgres and connect to it from a Ploy worker.",
			},
		],
	},
	{
		slug: "railway",
		competitor: "Railway",
		competitorUrl: "https://railway.com",
		competitorDescription:
			"Proprietary hosted platform for deploying containers, databases, and services with usage-based billing.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "From $0",
		competitorPriceNote: "Trial credit, then usage-based",
		summary:
			"Railway runs any container and bills for the CPU and memory it uses. Ploy runs workers that scale to zero, with queues, workflows, and auth built in, open source and self-hostable.",
		heading: "Ploy vs Railway",
		description:
			"Railway deploys services and databases from a project canvas and bills by the second for the resources they use. Ploy is an open-source serverless cloud: workers that scale to zero, with SQLite databases, queues, cron, durable workflows, sandboxes, auth, and model access built in, and you can run all of it on your own infrastructure.",
		badges: ["Open source", "Self-hostable", "Scales to zero", "No lock-in"],
		metaTitle:
			"Ploy vs Railway — open serverless cloud vs usage-based containers",
		metaDescription:
			"Compare Ploy and Railway: Railway runs containers and databases with usage-based billing; Ploy is an open-source serverless cloud with workers, SQLite databases, queues, cron, workflows, and auth included, self-hostable.",
		angle: {
			title: "Containers you compose, or a backend you declare",
			paragraphs: [
				"Railway is a fast way to run almost anything: point it at a repository or a Docker image, add Postgres, Redis, or another database from a template, and wire the services together on a canvas. Services keep running, and you pay for the CPU, memory, and egress they use.",
				"Ploy takes a narrower, more opinionated route. Your code runs as JavaScript or TypeScript workers that scale with traffic and down to zero, and the backend pieces — a database, queues, cron, durable workflows, auth — are declared in ploy.yaml rather than deployed as separate services. You get fewer moving parts to operate, and the whole platform is open source if you want to run it yourself.",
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
						competitor: "Bring your own cloud (Enterprise)",
					},
					{
						title: "Open source",
						description: "Full access to source code",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Compute model",
						description: "How your code is run and billed",
						ploy: "Isolate-based workers, scale to zero",
						competitor: "Containers billed per second of use",
					},
					{
						title: "Idle services",
						description: "What happens with no traffic",
						ploy: "Scale to zero by default",
						competitor: "Opt-in Serverless sleeping",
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
						competitor: "GitHub, CLI, or a Docker image",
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
						ploy: "3 repositories, unlimited previews",
						competitor: "30-day trial credit, then a limited free plan",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Hobby at $5/month minimum usage",
					},
					{
						title: "Bandwidth",
						description: "Data transfer",
						ploy: "Unlimited when self-hosted",
						competitor: "Egress billed per GB",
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
						competitor: "Most languages, or any Dockerfile",
					},
					{
						title: "Custom domains",
						description: "Use your own domain names",
						ploy: "Pro plan",
						competitor: "Hobby and Pro",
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
						title: "Config as code",
						description: "Declare the project in the repository",
						ploy: "ploy.yaml",
						competitor: "railway.toml or railway.json",
					},
				],
			},
			platformServices({
				databases: "Any open-source database, from templates",
				queues: "Bring your own",
				cron: "Cron jobs",
				workflows: "Bring your own",
				storage: "Volumes and buckets",
				sandboxes: "Railway Sandboxes",
				ai: "Bring your own provider",
				auth: "Bring your own",
			}),
		],
		reasons: [
			{
				title: "Nothing idling",
				body: "Workers scale to zero by default, so a quiet project is not holding a running container.",
			},
			{
				title: "The backend is included",
				body: "Queues, durable workflows, cron, storage, and auth are part of the platform, not services you deploy and maintain.",
			},
			{
				title: "Open source and self-hostable",
				body: "Run the whole platform on your own infrastructure under AGPLv3 with no licence fee.",
			},
			{
				title: "Built for agents",
				body: "Sandboxes, durable workflows, and an OpenAI-compatible AI gateway sit next to your app.",
			},
		],
		fit: {
			ploy: [
				"Your app is TypeScript and you want queues, workflows, and auth without deploying a service for each.",
				"You would rather not keep containers running between requests.",
				"You need to self-host on infrastructure you control, not only bring a cloud account.",
				"You want to deploy without a GitHub account, from a laptop, CI, or an agent.",
			],
			competitor: [
				"You run services in many languages, or anything that ships as a Docker image.",
				"You want Postgres, MySQL, Redis, or another open-source database next to your app in one click.",
				"Your workload is long-running and always on, such as a game server, a bot, or a websocket backend.",
			],
		},
		faq: [
			{
				question: "Can I move a Railway service to Ploy?",
				answer:
					"Node.js and TypeScript apps usually can: connect the repository and add a ploy.yaml with the build command. Railway cron jobs become cron triggers, and a worker service that drains a Redis queue becomes a Ploy queue consumer. Services in other languages, or that need a persistent volume, are a better fit for Railway.",
			},
			{
				question: "How is pricing different?",
				answer:
					"Railway charges for the CPU, memory, volume storage, and egress your services use, with a monthly minimum on paid plans. Ploy's managed cloud has a free plan and a Pro plan at $10/month per organization, and self-hosting is free with no usage limits.",
			},
			{
				question: "Does Ploy run databases like Railway?",
				answer:
					"Ploy gives every project its own SQLite database with migrations applied from git on deploy, plus key-value state, a cache, and file storage. It does not host arbitrary database servers; if you need Postgres or MySQL, you can keep a managed instance and connect to it from a worker.",
			},
		],
	},
	{
		slug: "fly",
		competitor: "Fly.io",
		competitorUrl: "https://fly.io",
		competitorDescription:
			"Proprietary cloud that runs container images as fast-booting virtual machines in regions worldwide.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "Usage-based",
		competitorPriceNote: "Machines billed by the second",
		summary:
			"Fly.io gives you virtual machines you place in regions and assemble a stack on. Ploy gives you a serverless platform with the database, queues, workflows, and auth already there.",
		heading: "Ploy vs Fly.io",
		description:
			"Fly.io runs your container images as Machines, fast-booting virtual machines you place in the regions you choose. Ploy is an open-source serverless cloud: workers that scale to zero, with SQLite databases, queues, cron, durable workflows, sandboxes, auth, and model access built in, on our cloud or your own infrastructure.",
		badges: [
			"Open source",
			"Self-hostable",
			"Batteries included",
			"No servers to run",
		],
		metaTitle: "Ploy vs Fly.io — open serverless cloud vs virtual machines",
		metaDescription:
			"Compare Ploy and Fly.io: Fly.io runs container images as virtual machines you manage; Ploy is an open-source serverless cloud with workers, SQLite databases, queues, cron, workflows, and auth included, self-hostable.",
		angle: {
			title: "Machines you run, or a platform you deploy to",
			paragraphs: [
				"Fly.io is infrastructure with good ergonomics: you hand it a Docker image, it boots it as a Machine in the regions you pick, and you decide how many run, how big they are, and when they stop. Anything that runs in a container runs there, and you build the rest of the stack — queues, schedulers, object storage — out of more Machines or partner extensions.",
				"Ploy sits a level higher. You push JavaScript or TypeScript code, and it runs as workers that scale with traffic, with a database, queues, cron, durable workflows, storage, and auth declared in ploy.yaml. There are no Machines to size, no health checks to tune, and the platform itself is open source, so you can run it on your own servers.",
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
						description: "Full access to the platform's source",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Compute model",
						description: "How your code is run and billed",
						ploy: "Isolate-based workers, scale to zero",
						competitor: "Virtual machines from container images",
					},
					{
						title: "Idle apps",
						description: "What happens with no traffic",
						ploy: "Scale to zero by default",
						competitor: "Machines can auto-stop and auto-start",
					},
					{
						title: "Preview deployments",
						description: "A URL for every branch",
						ploy: true,
						competitor: "Review apps via GitHub Actions",
					},
					{
						title: "Deploy workflow",
						description: "How code reaches production",
						ploy: "Git push, CLI, or Ploy Git",
						competitor: "flyctl from your machine or CI",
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
						title: "Managed plan",
						description: "How the managed service is billed",
						ploy: "Free plan, or Pro at $10/month per organization",
						competitor: "Pay as you go, billed by the second",
					},
					{
						title: "Managed database",
						description: "A hosted SQL database",
						ploy: "SQLite per project, included",
						competitor: "Managed Postgres from $38/month",
					},
					{
						title: "Bandwidth",
						description: "Data transfer",
						ploy: "Unlimited when self-hosted",
						competitor: "Egress billed per GB by region",
					},
					{
						title: "Support",
						description: "Getting help",
						ploy: "Community support, priority on Pro",
						competitor: "Community, paid plans from $29/month",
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
						competitor: "Anything that runs in a container",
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
						title: "Operations",
						description: "What you manage yourself",
						ploy: "Code and ploy.yaml",
						competitor: "Machines, regions, scaling, and volumes",
					},
					{
						title: "Config as code",
						description: "Declare the project in the repository",
						ploy: "ploy.yaml",
						competitor: "fly.toml",
					},
				],
			},
			platformServices({
				databases: "Managed Postgres",
				queues: "Bring your own",
				cron: "Cron Manager or scheduled Machines",
				workflows: "Bring your own",
				storage: "Volumes, partner object storage",
				sandboxes: "Sprites",
				ai: "Bring your own provider",
				auth: "Bring your own",
			}),
		],
		reasons: [
			{
				title: "No servers to run",
				body: "There are no Machines to size, place, or restart; workers scale with traffic and down to zero.",
			},
			{
				title: "The backend is included",
				body: "Databases, queues, cron, workflows, storage, and auth are declared in ploy.yaml, not assembled from extra apps.",
			},
			{
				title: "Open source and self-hostable",
				body: "Run the whole platform on your own infrastructure under AGPLv3 with no licence fee.",
			},
			{
				title: "Git-native previews",
				body: "Every branch gets its own deployment URL without writing a CI workflow.",
			},
		],
		fit: {
			ploy: [
				"Your app is TypeScript and you want to ship features, not operate virtual machines.",
				"You want a database, queues, workflows, and auth without deploying a separate app for each.",
				"You want preview URLs per branch out of the box, from GitHub or Ploy Git.",
				"You need the platform itself to run on your own infrastructure.",
			],
			competitor: [
				"You need to run arbitrary containers, in any language, close to users in specific regions.",
				"You want low-level control over VM size, placement, volumes, and private networking.",
				"Your workload is a long-running process such as a database, a game server, or a websocket hub.",
			],
		},
		faq: [
			{
				question: "Is Ploy a replacement for Fly.io?",
				answer:
					"For JavaScript and TypeScript web apps and APIs, often yes: connect the repository, add a ploy.yaml, and the app runs as a worker with its database and background jobs attached. For arbitrary containers, other languages, or software that needs a full VM, Fly.io is the better tool.",
			},
			{
				question:
					"Does Ploy have something like Fly.io Sprites for running code?",
				answer:
					"Yes. Ploy Sandboxes give a worker an isolated, long-lived environment to run shell commands, read and write files, clone repositories, and stream output. Each sandbox keeps its state between requests, which suits build steps, code execution, and AI agents.",
			},
			{
				question: "How do scheduled jobs compare?",
				answer:
					"On Fly.io, scheduled work usually means running a scheduler app or scheduled Machines. On Ploy, you add cron triggers to ploy.yaml and implement a scheduled handler; schedules can run down to the second, and durable timers can fire a worker later.",
			},
		],
	},
	{
		slug: "cloudflare",
		competitor: "Cloudflare",
		competitorUrl: "https://workers.cloudflare.com",
		competitorDescription:
			"Proprietary serverless platform for Workers and Pages, with storage, database, and queue products billed separately.",
		competitorLabel: "Proprietary & hosted",
		competitorPrice: "From $0",
		competitorPriceNote: "Workers Paid from $5/month",
		summary:
			"Both run serverless code with databases, queues, and workflows. The difference is ownership: an open platform you can self-host, or a proprietary network with each product metered on its own.",
		heading: "Ploy vs Cloudflare",
		description:
			"Cloudflare Workers and Pages run serverless code on Cloudflare's network, with storage, databases, queues, and workflows offered as separate products. Ploy is an open-source serverless cloud with SQLite databases, queues, cron, durable workflows, sandboxes, auth, and model access in one platform, and you can run all of it on your own infrastructure.",
		badges: ["Open source", "Self-hostable", "Auth included", "No lock-in"],
		metaTitle:
			"Ploy vs Cloudflare Workers — open serverless cloud vs proprietary edge",
		metaDescription:
			"Compare Ploy and Cloudflare Workers and Pages: Ploy is an open-source serverless cloud with databases, queues, cron, durable workflows, sandboxes, and auth included, self-hostable with no lock-in.",
		angle: {
			title: "Similar building blocks, different ownership",
			paragraphs: [
				"Cloudflare's developer platform is a broad set of products: Workers and Pages for code, and separate services for key-value storage, object storage, SQL, queues, workflows, containers, and AI, each with its own limits and pricing. It all runs on Cloudflare's network, and that is the only place it runs.",
				"Ploy covers much of the same ground as one platform. Databases, queues, cron, durable workflows, storage, sandboxes, auth, and model access are declared in ploy.yaml next to your code. The platform is open source under AGPLv3, so you can run it on our managed cloud today and on your own infrastructure tomorrow without rewriting the app.",
			],
		},
		categories: [
			{
				category: "Deployment & infrastructure",
				rows: [
					{
						title: "Self-hosting option",
						description: "Run the whole platform on your own infrastructure",
						ploy: "Run the full platform yourself",
						competitor: false,
					},
					{
						title: "Open source",
						description: "Full access to the platform's source",
						ploy: "AGPLv3",
						competitor: false,
					},
					{
						title: "Vendor lock-in",
						description: "Freedom to migrate",
						ploy: "Same code runs self-hosted",
						competitor: "Tied to Cloudflare's network",
					},
					{
						title: "Runtime",
						description: "Where your code executes",
						ploy: "Isolate-based serverless runtime",
						competitor: "Workers on Cloudflare's network",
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
						competitor: "GitHub, GitLab",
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
						ploy: "3 repositories, unlimited previews",
						competitor: "100,000 requests/day (Workers Free)",
					},
					{
						title: "Paid plan",
						description: "First paid tier",
						ploy: "Pro at $10/month per organization",
						competitor: "Workers Paid from $5/month, plus usage",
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
						title: "API access",
						description: "Programmatic deployment management",
						ploy: "REST API and CLI",
						competitor: "REST API and CLI",
					},
				],
			},
			platformServices({
				databases: "D1",
				queues: "Cloudflare Queues",
				cron: "Cron Triggers",
				workflows: "Cloudflare Workflows",
				storage: "KV, R2, Durable Objects",
				sandboxes: "Sandboxes (Workers Paid)",
				ai: "AI Gateway, Workers AI",
				auth: "Bring your own",
			}),
		],
		reasons: [
			{
				title: "Open source",
				body: "The core platform, including the dashboard, builder, runtime, databases, and queues, is AGPLv3, so you can read how every primitive works.",
			},
			{
				title: "Self-host on your terms",
				body: "Run the same platform on bare metal or any cloud when data residency or procurement requires it.",
			},
			{
				title: "Auth is built in",
				body: "User sign-up, sign-in, and sessions are part of the platform and stored in your own database.",
			},
			{
				title: "One platform, one config",
				body: "Databases, queues, cron, workflows, storage, sandboxes, and AI are declared in a single ploy.yaml.",
			},
		],
		fit: {
			ploy: [
				"You want serverless with databases, queues, and workflows, but on a platform you can inspect and run yourself.",
				"Data residency or procurement means the platform has to run inside your own infrastructure.",
				"You want authentication included instead of adding a separate identity provider.",
				"You want to deploy without a GitHub account, from a laptop, CI, or an agent.",
			],
			competitor: [
				"You already use Cloudflare for DNS, CDN, and security and want compute on the same network.",
				"You serve mostly static assets and want free, unlimited static requests.",
				"You need Cloudflare-specific products such as its browser automation, zero-trust access, or CDN and security features.",
			],
		},
		faq: [
			{
				question:
					"Can I self-host Ploy the way I cannot self-host Cloudflare's platform?",
				answer:
					"Yes. Ploy is open source under AGPLv3 and the entire platform, including the dashboard, builder, runtime, databases, and queues, runs with Docker on your own infrastructure. There is no licence fee and no usage limit when self-hosting.",
			},
			{
				question: "Does Ploy include authentication?",
				answer:
					"Yes. Ploy Auth handles user sign-up, sign-in, and sessions, and stores users in your project's own database. You enable it in ploy.yaml rather than integrating a separate identity provider.",
			},
			{
				question: "How do the platform services compare?",
				answer:
					"Both platforms offer SQL databases, queues, cron, durable workflows, key-value and object storage, sandboxes, and AI model access. On Ploy they are part of one platform and declared in ploy.yaml; on Cloudflare they are separate products, each with its own limits and pricing, some of which require the Workers Paid plan.",
			},
		],
	},
];

export const comparisonBySlug: Record<string, Comparison> = Object.fromEntries(
	comparisons.map((comparison) => [comparison.slug, comparison]),
);
