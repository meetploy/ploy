import type { FaqItem } from "@/lib/faq";

/**
 * Data for the /alternatives pages: honest, ranked lists of real options for
 * someone leaving a platform, with Ploy as one entry among them.
 *
 * Every price and limit about another product was read from that product's own
 * pricing or docs page on the `reviewed` date and is linked in `sourceUrl`.
 * Re-verify all of them each quarter and bump `ALTERNATIVES_REVIEWED`.
 */
export const ALTERNATIVES_REVIEWED = "2026-11-18";

export type PlatformId =
	| "ploy"
	| "vercel"
	| "netlify"
	| "cloudflare"
	| "railway"
	| "render"
	| "fly"
	| "heroku"
	| "coolify"
	| "dokploy"
	| "supabase"
	| "firebase"
	| "appwrite"
	| "pocketbase"
	| "convex";

export interface Platform {
	id: PlatformId;
	name: string;
	url: string;
	/** Category label, e.g. "Open-source serverless cloud". */
	kind: string;
	openSource: string;
	selfHost: string;
	/** Entry pricing, as published on `sourceUrl`. */
	pricing: string;
	sourceUrl: string;
	strengths: string;
	tradeoffs: string;
}

export const platforms: Record<PlatformId, Platform> = {
	ploy: {
		id: "ploy",
		name: "Ploy",
		url: "https://meetploy.com",
		kind: "Open-source serverless cloud",
		openSource: "Yes, AGPLv3",
		selfHost: "Yes, free",
		pricing:
			"7-day free trial with a card, then Pro $10/month per organization; Free plan with limits after cancelling; free to self-host with no usage limits",
		sourceUrl: "https://meetploy.com/pricing",
		strengths:
			"Git push deploys Next.js, Vite, and TanStack Start apps, static sites, and TypeScript workers, with SQLite databases, queues, cron, durable workflows, state, file storage, sandboxes, auth, and an AI gateway declared in one ploy.yaml. The whole platform is open source and runs on your own servers.",
		tradeoffs:
			"Ploy runs TypeScript and JavaScript, not arbitrary Docker containers, so Python, Go, or Rails services need another home. Databases are SQLite rather than Postgres, git sources are GitHub and Ploy Git, and the ecosystem is younger than the incumbents'. The AI gateway is part of the Pro plan. A price for model usage is not published yet.",
	},
	vercel: {
		id: "vercel",
		name: "Vercel",
		url: "https://vercel.com",
		kind: "Managed frontend cloud",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Hobby $0 for personal, non-commercial use; Pro $20/month platform fee with $20 usage credit and one seat, extra seats $20/month",
		sourceUrl: "https://vercel.com/pricing",
		strengths:
			"The company behind Next.js, with the most complete support for it, preview deployments, a global CDN, and newer products for queues, workflows, sandboxes, and model access.",
		tradeoffs:
			"The free Hobby plan is limited to personal, non-commercial use, Pro combines a platform fee, seats, and metered usage, databases come from marketplace partners, and the platform cannot be self-hosted.",
	},
	netlify: {
		id: "netlify",
		name: "Netlify",
		url: "https://www.netlify.com",
		kind: "Managed web platform",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Free with 300 credits/month; Personal $9/month with 1,000 credits; Pro $20/month from 3,000 credits",
		sourceUrl: "https://www.netlify.com/pricing/",
		strengths:
			"Git deploys with deploy previews, forms, serverless and scheduled functions, a built-in Postgres database, and unlimited members on the Pro plan.",
		tradeoffs:
			"Usage is metered in credits that cover deploys, compute, bandwidth, and requests; when a Free or unfunded account runs out, its projects are paused until the next cycle. The platform is proprietary and cannot be self-hosted.",
	},
	cloudflare: {
		id: "cloudflare",
		name: "Cloudflare Workers and Pages",
		url: "https://workers.cloudflare.com",
		kind: "Global serverless platform",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Workers Free: 100,000 requests/day with 10 ms of CPU per invocation; Workers Paid from $5/month with 10 million requests included",
		sourceUrl: "https://developers.cloudflare.com/workers/platform/pricing/",
		strengths:
			"A very large global network, a generous free tier, no charge for data transfer, and a broad set of primitives: key-value, SQL, object storage, queues, workflows, and stateful objects.",
		tradeoffs:
			"The free plan allows 10 milliseconds of CPU time per invocation, each product is configured and billed on its own meter, and the platform is managed-only.",
	},
	railway: {
		id: "railway",
		name: "Railway",
		url: "https://railway.com",
		kind: "Container platform",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Free $0 with $5 of monthly credit after a 30-day trial; Hobby $5/month and Pro $20/month minimum usage, then per-second vCPU and memory billing",
		sourceUrl: "https://railway.com/pricing",
		strengths:
			"Deploys any GitHub repository or Docker image in any language, with one-click Postgres, MySQL, Redis, and MongoDB, cron jobs, preview environments, and a visual project canvas.",
		tradeoffs:
			"Billing follows the CPU and memory your containers hold, so always-on services cost money while idle. The Free plan is capped at 1 vCPU and 0.5 GB of RAM per service, and the platform cannot be self-hosted.",
	},
	render: {
		id: "render",
		name: "Render",
		url: "https://render.com",
		kind: "Managed cloud for services and databases",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Hobby workspace $0/month plus compute; Pro $25/month plus compute; web services from $7/month",
		sourceUrl: "https://render.com/pricing",
		strengths:
			"Web services, background workers, cron jobs, free static sites, managed Postgres with point-in-time recovery, and a Redis-compatible key-value store, in any language or as a Docker container.",
		tradeoffs:
			"Free web services spin down after 15 minutes without traffic and take about a minute to start again, free Postgres databases expire 30 days after creation, and every always-on service is a separate monthly instance.",
	},
	fly: {
		id: "fly",
		name: "Fly.io",
		url: "https://fly.io",
		kind: "Micro-VM platform",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Pay as you go with no platform fee; the smallest always-on Machine is $2.19/month, and monthly bills under $5 are waived",
		sourceUrl: "https://fly.io/docs/about/pricing/",
		strengths:
			"Runs Docker images as fast-starting virtual machines in many regions, billed by the second, with volumes, private networking, and machines that stop when idle.",
		tradeoffs:
			"It is closer to infrastructure than to a managed platform: you work through a CLI and a config file, and you need a card on file once the 7-day, $1 trial ends.",
	},
	heroku: {
		id: "heroku",
		name: "Heroku",
		url: "https://www.heroku.com",
		kind: "Managed platform as a service",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Eco dynos $5/month for 1,000 dyno hours; Basic dynos $7/month each; Postgres from $5/month",
		sourceUrl: "https://www.heroku.com/pricing/",
		strengths:
			"The original git push platform: buildpacks for most languages, a large add-on marketplace, managed Postgres and key-value stores, and years of operational maturity.",
		tradeoffs:
			"There is no free plan, Eco dynos sleep after 30 minutes of inactivity, and a production app is priced as dynos plus data add-ons, which adds up quickly.",
	},
	coolify: {
		id: "coolify",
		name: "Coolify",
		url: "https://coolify.io",
		kind: "Open-source self-hosted platform",
		openSource: "Yes",
		selfHost: "Yes, free",
		pricing:
			"Free to self-host; Coolify Cloud $5/month for two connected servers, $3/month per extra server",
		sourceUrl: "https://coolify.io/pricing",
		strengths:
			"Turns servers you own into a platform: git deploys, Docker-based apps in any language, databases, and a large catalogue of one-click services.",
		tradeoffs:
			"You run the servers, backups, and upgrades. It deploys containers rather than providing serverless primitives, so queues, workflows, and scale-to-zero are yours to assemble.",
	},
	dokploy: {
		id: "dokploy",
		name: "Dokploy",
		url: "https://dokploy.com",
		kind: "Open-source self-hosted platform",
		openSource: "Yes",
		selfHost: "Yes, free",
		pricing: "Free to self-host; Dokploy Cloud from $4.50/month per server",
		sourceUrl: "https://dokploy.com/pricing",
		strengths:
			"A self-hosted deployment panel for Docker and Docker Compose apps, databases with backups, and multi-server setups.",
		tradeoffs:
			"Like any self-hosted container platform, you own the servers and their uptime, and there is no built-in serverless runtime, queue, or workflow engine.",
	},
	supabase: {
		id: "supabase",
		name: "Supabase",
		url: "https://supabase.com",
		kind: "Open-source Postgres backend",
		openSource: "Yes",
		selfHost: "Yes, with Docker",
		pricing:
			"Free: 500 MB database, 50,000 monthly active users, 2 active projects; Pro from $25/month",
		sourceUrl: "https://supabase.com/pricing",
		strengths:
			"A full Postgres database with auth, file storage, edge functions, realtime subscriptions, vector search, cron, and queues, with an open-source stack you can run yourself.",
		tradeoffs:
			"Free projects are paused after one week of inactivity and limited to two active projects. It is a backend, not an app host, so the frontend is deployed somewhere else.",
	},
	firebase: {
		id: "firebase",
		name: "Firebase",
		url: "https://firebase.google.com",
		kind: "Google's app development platform",
		openSource: "No",
		selfHost: "No",
		pricing:
			"Spark plan free with quotas such as 1 GiB of Firestore data and 50,000 reads per day; Blaze plan pay as you go",
		sourceUrl: "https://firebase.google.com/pricing",
		strengths:
			"Firestore, authentication, hosting, push messaging, crash reporting, and analytics with first-class mobile SDKs and deep integration with Google Cloud.",
		tradeoffs:
			"It is proprietary and cannot be self-hosted, the main database is a document store billed per read and write, and Cloud Functions require the pay-as-you-go Blaze plan.",
	},
	appwrite: {
		id: "appwrite",
		name: "Appwrite",
		url: "https://appwrite.io",
		kind: "Open-source backend platform",
		openSource: "Yes",
		selfHost: "Yes, with Docker",
		pricing: "Free plan and paid cloud plans; free to self-host",
		sourceUrl: "https://appwrite.io/pricing",
		strengths:
			"Auth, databases, storage, functions, messaging, and site hosting behind one console, with SDKs for web and mobile and a self-hosted option.",
		tradeoffs:
			"On the cloud Free plan a project is frozen when it reaches a resource limit, and self-hosting means operating a multi-container Docker stack.",
	},
	pocketbase: {
		id: "pocketbase",
		name: "PocketBase",
		url: "https://pocketbase.io",
		kind: "Open-source backend in one file",
		openSource: "Yes",
		selfHost: "Yes, a single binary",
		pricing: "Free; you host it",
		sourceUrl: "https://pocketbase.io",
		strengths:
			"A single executable with an embedded SQLite database, realtime subscriptions, auth, file storage, and an admin dashboard. Nothing is simpler to run on a small server.",
		tradeoffs:
			"It is designed for one server, there is no official managed hosting, and it is still pre-1.0, so upgrades can include breaking changes.",
	},
	convex: {
		id: "convex",
		name: "Convex",
		url: "https://www.convex.dev",
		kind: "Reactive backend platform",
		openSource: "Yes",
		selfHost: "Yes",
		pricing:
			"Free & Starter $0 with pay as you go; Professional $25 per developer/month",
		sourceUrl: "https://www.convex.dev/pricing",
		strengths:
			"A TypeScript backend where queries are reactive by default: a document database, server functions, crons, file storage, search, and auth that stay in sync with the client.",
		tradeoffs:
			"Data lives in Convex's own document model rather than SQL, the Professional plan is priced per developer, and custom domains start on that plan.",
	},
};

export interface AlternativeOption {
	platform: PlatformId;
	/** Who should pick this option when leaving the page's competitor. */
	bestFor: string;
}

export interface AlternativesEntry {
	slug: string;
	competitor: string;
	competitorUrl: string;
	metaTitle: string;
	metaDescription: string;
	heading: string;
	/** Answer-first opening paragraph, quotable on its own. */
	intro: string;
	/** Card copy for the /alternatives index. */
	summary: string;
	goodAt: string[];
	whyLeave: { title: string; body: string }[];
	options: AlternativeOption[];
	howToChoose: { need: string; pick: string }[];
	faq: FaqItem[];
	/** Feature page slugs this page links to. */
	features: string[];
	/** Slug of the matching /compare page, when one exists. */
	compare?: string;
}

export const alternatives: AlternativesEntry[] = [
	{
		slug: "vercel",
		competitor: "Vercel",
		competitorUrl: "https://vercel.com",
		metaTitle: "8 Vercel alternatives compared: open source and managed",
		metaDescription:
			"The best Vercel alternatives compared honestly: Ploy, Netlify, Cloudflare, Railway, Render, Coolify, Dokploy, and Fly.io, with pricing, self-hosting, and who each one suits.",
		heading: "Vercel alternatives",
		intro:
			"The best Vercel alternatives are Ploy if you want an open-source platform with the backend included, Netlify or Cloudflare if you want another managed frontend host, Railway, Render, or Fly.io if you need containers, and Coolify or Dokploy if you want to run everything on your own servers. Which one fits depends on why you are leaving.",
		summary:
			"Eight real options for teams leaving Vercel, from managed frontend hosts to open-source platforms you run yourself.",
		goodAt: [
			"Next.js: Vercel builds the framework and supports its newest features first.",
			"Preview deployments, instant rollbacks, and a polished dashboard.",
			"A global CDN with image optimization and caching that need no setup.",
		],
		whyLeave: [
			{
				title: "The bill is hard to predict",
				body: "Pro is a $20 platform fee plus $20 per additional seat plus metered usage across CPU, memory, invocations, and more than a dozen other resources.",
			},
			{
				title: "The free plan is not for businesses",
				body: "Vercel's terms limit the Hobby plan to personal or non-commercial use, so a product that earns money needs Pro from day one.",
			},
			{
				title: "The backend is assembled from parts",
				body: "Databases come from marketplace partners, each with its own account, limits, and invoice.",
			},
			{
				title: "It cannot be self-hosted",
				body: "Data residency, procurement, or cost rules that require your own infrastructure rule Vercel out.",
			},
		],
		options: [
			{
				platform: "ploy",
				bestFor:
					"Teams that want the Vercel workflow, git push and a preview URL per branch, with databases, queues, cron, and workflows included and the option to self-host.",
			},
			{
				platform: "netlify",
				bestFor:
					"Static and Jamstack sites that want a managed host with forms and deploy previews, and a team that does not want to pay per seat.",
			},
			{
				platform: "cloudflare",
				bestFor:
					"Global, latency-sensitive apps that fit a serverless runtime and benefit from free data transfer.",
			},
			{
				platform: "railway",
				bestFor:
					"Full-stack apps with a backend in any language and a Postgres database, deployed as containers.",
			},
			{
				platform: "render",
				bestFor:
					"Teams that want predictable per-instance pricing for web services, workers, and managed Postgres.",
			},
			{
				platform: "coolify",
				bestFor:
					"Developers who want to own their servers and deploy any Dockerized app to them for free.",
			},
			{
				platform: "dokploy",
				bestFor:
					"Self-hosters who organize deployments around Docker Compose and several servers.",
			},
			{
				platform: "fly",
				bestFor:
					"Apps that need full virtual machines close to users in many regions.",
			},
		],
		howToChoose: [
			{
				need: "Open source and self-hostable, still serverless",
				pick: "Ploy",
			},
			{
				need: "A managed host for a static or marketing site",
				pick: "Netlify",
			},
			{ need: "The lowest latency worldwide", pick: "Cloudflare" },
			{
				need: "A Python, Go, or Rails backend next to the frontend",
				pick: "Railway or Render",
			},
			{
				need: "Everything on servers you already pay for",
				pick: "Coolify or Dokploy",
			},
			{ need: "Next.js features on the day they ship", pick: "Stay on Vercel" },
		],
		faq: [
			{
				question: "What is the best open-source alternative to Vercel?",
				answer:
					"Ploy, Coolify, and Dokploy are the main open-source options. Ploy is the closest to Vercel's model: a serverless platform with git push deploys and preview URLs, plus built-in databases, queues, cron, and workflows, under AGPLv3. Coolify and Dokploy deploy Docker containers to servers you manage.",
			},
			{
				question:
					"Is there a free alternative to Vercel for commercial projects?",
				answer:
					"Yes. Vercel's Hobby plan is restricted to personal or non-commercial use. Ploy, Coolify, and Dokploy are free to self-host for any purpose their licences allow. Ploy's managed cloud starts with a 7-day Pro trial that needs a card; its Free plan, which an organization moves to after cancelling, has no non-commercial restriction.",
			},
			{
				question: "Can I host Next.js without Vercel?",
				answer:
					"Yes. Next.js runs on Ploy, Netlify, Cloudflare, Railway, Render, Fly.io, and self-hosted platforms. On Ploy a Next.js app needs a short ploy.yaml and gets preview deployments, skew protection, and bindings for databases and queues.",
			},
			{
				question: "Which Vercel alternative is cheapest?",
				answer:
					"Self-hosting Ploy, Coolify, or Dokploy costs only the server. Among managed plans, Cloudflare Workers Paid starts at $5 per month, Railway Hobby at $5, Netlify Personal at $9, and Ploy Pro at $10 per month for the whole organization rather than per seat.",
			},
		],
		features: ["self-hosting", "auto-deploys", "database", "workflows"],
		compare: "vercel",
	},
	{
		slug: "netlify",
		competitor: "Netlify",
		competitorUrl: "https://www.netlify.com",
		metaTitle: "6 Netlify alternatives compared: open source and managed",
		metaDescription:
			"Netlify alternatives compared honestly: Ploy, Vercel, Cloudflare, Render, Railway, and Coolify, with current pricing, self-hosting options, and who each one suits.",
		heading: "Netlify alternatives",
		intro:
			"The best Netlify alternatives are Ploy for a git-based workflow with a full backend included, Vercel for Next.js, Cloudflare for global static and serverless hosting with free data transfer, Render or Railway when the app needs long-running services, and Coolify when you want to host on your own servers.",
		summary:
			"Six options for teams that have outgrown static hosting or Netlify's credit-based pricing.",
		goodAt: [
			"Git-based deploys with a preview for every pull request, which Netlify popularized.",
			"Static sites with forms, redirects, and serverless functions close at hand.",
			"Unlimited team members on the Pro plan.",
		],
		whyLeave: [
			{
				title: "Credits run out",
				body: "Netlify meters deploys, compute, bandwidth, and requests from one credit pool. A production deploy costs 15 credits and a gigabyte of bandwidth 20, and when a Free account's 300 credits are spent its projects are paused.",
			},
			{
				title: "The app grew a backend",
				body: "Queues and durable multi-step workflows are not part of the platform, so they end up on another service.",
			},
			{
				title: "No self-hosting",
				body: "Netlify is a managed, proprietary platform with no way to run it on your own infrastructure.",
			},
		],
		options: [
			{
				platform: "ploy",
				bestFor:
					"Sites that became apps: the same git push and preview workflow, plus workers, SQLite databases, queues, cron, and durable workflows, open source and self-hostable.",
			},
			{
				platform: "vercel",
				bestFor:
					"Next.js projects that want the framework's own host and are comfortable with usage-based pricing.",
			},
			{
				platform: "cloudflare",
				bestFor:
					"Static sites and edge functions with heavy traffic, where free data transfer matters.",
			},
			{
				platform: "render",
				bestFor:
					"Static sites that are free to host, next to web services and a managed Postgres database.",
			},
			{
				platform: "railway",
				bestFor:
					"Projects whose backend is a container in any language with a database beside it.",
			},
			{
				platform: "coolify",
				bestFor:
					"Agencies and developers hosting many small sites on a server they already own.",
			},
		],
		howToChoose: [
			{ need: "A backend, database, and jobs with the frontend", pick: "Ploy" },
			{ need: "Next.js with the newest features", pick: "Vercel" },
			{ need: "High-traffic static hosting", pick: "Cloudflare" },
			{ need: "A long-running server process", pick: "Render or Railway" },
			{ need: "Your own servers", pick: "Coolify, or self-hosted Ploy" },
			{ need: "Built-in form handling", pick: "Stay on Netlify" },
		],
		faq: [
			{
				question: "Is there an open-source alternative to Netlify?",
				answer:
					"Yes. Ploy is an open-source serverless cloud under AGPLv3 that deploys static sites and frontends from git with preview URLs, and adds workers, databases, queues, and cron. Coolify is an open-source option for deploying containers to your own servers.",
			},
			{
				question: "What is the best free alternative to Netlify?",
				answer:
					"For static sites, Cloudflare and Render both host them for free. If you have a server, self-hosted Ploy and Coolify are free with no usage limits. Ploy's managed cloud starts with a 7-day trial of Pro and asks for a card at sign-up.",
			},
			{
				question: "How do I move a site from Netlify?",
				answer:
					"A static or Vite site moves by connecting the repository to the new host and setting the build command and output directory. On Ploy that is a three-line ploy.yaml; Netlify Functions become a worker and scheduled functions become cron triggers.",
			},
		],
		features: ["static-sites", "workers", "auto-deploys", "queues"],
		compare: "netlify",
	},
	{
		slug: "heroku",
		competitor: "Heroku",
		competitorUrl: "https://www.heroku.com",
		metaTitle: "6 Heroku alternatives compared, with current pricing",
		metaDescription:
			"Heroku alternatives compared honestly: Render, Railway, Fly.io, Ploy, Coolify, and Dokploy. What each costs, what it runs, and which one fits the app you are moving.",
		heading: "Heroku alternatives",
		intro:
			"The best Heroku alternatives are Render and Railway for the same git push experience with containers in any language, Fly.io for virtual machines in many regions, Ploy for TypeScript apps that want databases, queues, and cron built in on an open-source platform, and Coolify or Dokploy for hosting on your own servers.",
		summary:
			"Six places to take a Heroku app, depending on its language and how much of the platform you want to run.",
		goodAt: [
			"Git push deploys with buildpacks for most languages, which Heroku invented.",
			"A large marketplace of add-ons for data, logging, and monitoring.",
			"Managed Postgres and a long operational track record.",
		],
		whyLeave: [
			{
				title: "No free plan",
				body: "The lowest tier is the Eco plan at $5 per month for 1,000 dyno hours, and Eco dynos sleep after 30 minutes of inactivity.",
			},
			{
				title: "Dynos plus add-ons add up",
				body: "An always-on Basic dyno is $7 per month and a Standard-1X is $25, each with 0.5 GB of RAM, before a database, a key-value store, or a scheduler is added.",
			},
			{
				title: "Everything else is an add-on",
				body: "Queues, cron, and caching are separate products with their own plans rather than part of the platform.",
			},
		],
		options: [
			{
				platform: "render",
				bestFor:
					"The most direct Heroku replacement: web services, workers, cron jobs, and managed Postgres in any language.",
			},
			{
				platform: "railway",
				bestFor:
					"Teams that prefer usage-based billing and want databases created with one click.",
			},
			{
				platform: "fly",
				bestFor:
					"Apps that need several regions or full control over the virtual machine.",
			},
			{
				platform: "ploy",
				bestFor:
					"Node.js and TypeScript apps that can run as serverless workers: the database, queue, scheduler, and workflow engine Heroku sells as add-ons are included, and the platform is open source.",
			},
			{
				platform: "coolify",
				bestFor:
					"Moving a Dockerized Heroku app to a server you rent for a flat price.",
			},
			{
				platform: "dokploy",
				bestFor:
					"Self-hosting apps that are already described with Docker Compose.",
			},
		],
		howToChoose: [
			{
				need: "Rails, Django, or any language, managed",
				pick: "Render or Railway",
			},
			{ need: "Multi-region virtual machines", pick: "Fly.io" },
			{
				need: "A TypeScript app with jobs and a database, scale to zero",
				pick: "Ploy",
			},
			{ need: "A flat server bill", pick: "Coolify or Dokploy" },
			{
				need: "A specific Heroku add-on you depend on",
				pick: "Stay on Heroku",
			},
		],
		faq: [
			{
				question: "Is there a free alternative to Heroku?",
				answer:
					"Yes. Render has free web services that spin down when idle, and Railway has a Free plan with $5 of monthly credit whose services sleep when idle. Ploy, Coolify, and Dokploy are free to self-host. Ploy's managed cloud asks for a card at sign-up and is free for the first 7 days.",
			},
			{
				question: "Can Ploy run my Heroku app?",
				answer:
					"If it is a Node.js or TypeScript app that can run as a serverless worker or a Next.js, Vite, or TanStack Start app, yes. Ploy does not run long-lived containers, so Rails, Django, or Go services are better served by Render, Railway, or Fly.io.",
			},
			{
				question: "What replaces Heroku Scheduler and worker dynos?",
				answer:
					"On Render and Railway, cron jobs and background workers are separate services. On Ploy they are part of the app: cron expressions in ploy.yaml call a scheduled handler, and queues and durable workflows process background work without an always-on worker.",
			},
		],
		features: ["auto-deploys", "database", "queues", "cron"],
		compare: "heroku",
	},
	{
		slug: "railway",
		competitor: "Railway",
		competitorUrl: "https://railway.com",
		metaTitle: "7 Railway alternatives compared, with current pricing",
		metaDescription:
			"Railway alternatives compared honestly: Render, Fly.io, Ploy, Heroku, Coolify, Dokploy, and Vercel. Pricing, self-hosting, and which one fits your workload.",
		heading: "Railway alternatives",
		intro:
			"The best Railway alternatives are Render for containers with per-instance pricing, Fly.io for virtual machines in many regions, Ploy for TypeScript apps on an open-source serverless platform that scales to zero, Heroku for a mature add-on ecosystem, Coolify or Dokploy for your own servers, and Vercel for frontends.",
		summary:
			"Seven options for teams that want different pricing, a free tier, or a platform they can run themselves.",
		goodAt: [
			"Deploying any repository or Docker image with almost no configuration.",
			"One-click Postgres, MySQL, Redis, and MongoDB next to the app.",
			"A visual canvas that shows services and how they connect.",
		],
		whyLeave: [
			{
				title: "The free tier is small",
				body: "After a 30-day trial, the Free plan provides $5 of credit per month, puts idle services to sleep, and caps each one at 1 vCPU and 0.5 GB of RAM.",
			},
			{
				title: "Idle services still cost money",
				body: "Usage is billed per second for the memory and CPU a container holds, at $10 per GB and $20 per vCPU per month, whether or not it is serving requests.",
			},
			{
				title: "No self-hosting",
				body: "Railway is a managed, proprietary platform; bringing your own cloud is an Enterprise feature.",
			},
		],
		options: [
			{
				platform: "render",
				bestFor:
					"The same container model with fixed monthly instance prices instead of metered usage.",
			},
			{
				platform: "fly",
				bestFor:
					"Workloads that need to run close to users in many regions, with machines that stop when idle.",
			},
			{
				platform: "ploy",
				bestFor:
					"TypeScript APIs, full-stack JavaScript apps, and agents that can run serverless: nothing runs when there is no traffic, databases and queues are included, and the platform is open source and self-hostable.",
			},
			{
				platform: "heroku",
				bestFor:
					"Teams that want a long-established platform and its add-on marketplace.",
			},
			{
				platform: "coolify",
				bestFor:
					"Running the same Docker images on a server with a flat monthly price.",
			},
			{
				platform: "dokploy",
				bestFor: "Docker Compose projects on one or more of your own servers.",
			},
			{
				platform: "vercel",
				bestFor:
					"Frontend-heavy Next.js projects whose backend lives elsewhere.",
			},
		],
		howToChoose: [
			{ need: "Containers with a fixed monthly price", pick: "Render" },
			{ need: "Several regions", pick: "Fly.io" },
			{
				need: "Scale to zero, open source, backend services included",
				pick: "Ploy",
			},
			{ need: "A flat server bill", pick: "Coolify or Dokploy" },
			{
				need: "Any Docker image, managed, usage-based",
				pick: "Stay on Railway",
			},
		],
		faq: [
			{
				question: "Is there an open-source alternative to Railway?",
				answer:
					"Yes. Coolify and Dokploy are open-source platforms that deploy containers to your own servers, and Ploy is an open-source serverless cloud for TypeScript apps with databases, queues, cron, and workflows built in.",
			},
			{
				question: "What is the cheapest Railway alternative?",
				answer:
					"A self-hosted platform on a small server is usually cheapest for always-on containers. For apps with uneven traffic, a serverless platform such as Ploy costs less because nothing runs between requests; its Pro plan is $10 per month per organization.",
			},
			{
				question: "Can Ploy replace Railway?",
				answer:
					"For TypeScript and JavaScript apps, yes. Ploy does not run arbitrary Docker images or databases such as Postgres and Redis as services, so a Python or Go backend, or an app tied to Postgres, should stay on a container platform.",
			},
		],
		features: ["auto-deploys", "database", "self-hosting", "workers"],
		compare: "railway",
	},
	{
		slug: "supabase",
		competitor: "Supabase",
		competitorUrl: "https://supabase.com",
		metaTitle: "5 Supabase alternatives compared: open source and managed",
		metaDescription:
			"Supabase alternatives compared honestly: Firebase, Appwrite, PocketBase, Convex, and Ploy. Database model, pricing, self-hosting, and which backend fits your app.",
		heading: "Supabase alternatives",
		intro:
			"The best Supabase alternatives are Firebase for mobile apps on Google's stack, Appwrite for an open-source backend with a similar scope, PocketBase for a single-file backend on your own server, Convex for a reactive TypeScript backend, and Ploy when you want the backend and the app hosting on one open-source platform. None of them is a drop-in replacement if you depend on Postgres.",
		summary:
			"Five backends to consider when Supabase's pricing, pausing, or Postgres-first model does not fit.",
		goodAt: [
			"A real Postgres database with row-level security and SQL you fully control.",
			"Auth, storage, edge functions, and realtime behind one dashboard.",
			"An open-source stack that can be self-hosted with Docker.",
		],
		whyLeave: [
			{
				title: "Free projects pause",
				body: "Projects on the Free plan are paused after one week of inactivity, and an account is limited to two active free projects.",
			},
			{
				title: "The step to paid is large",
				body: "The Pro plan starts at $25 per month, with additional projects from $10 per month each.",
			},
			{
				title: "The app still needs a host",
				body: "Supabase is a backend. The frontend, its deploy pipeline, and preview environments live on another platform.",
			},
		],
		options: [
			{
				platform: "firebase",
				bestFor:
					"Mobile-first apps that want push messaging, crash reporting, and analytics from the same vendor.",
			},
			{
				platform: "appwrite",
				bestFor:
					"Teams that want Supabase's scope, auth, databases, storage, and functions, in a different open-source product.",
			},
			{
				platform: "pocketbase",
				bestFor:
					"Side projects and internal tools that fit on one small server.",
			},
			{
				platform: "convex",
				bestFor:
					"TypeScript apps where live-updating data is the core of the product.",
			},
			{
				platform: "ploy",
				bestFor:
					"Apps that want one platform for the frontend, the API, a SQLite database, auth, file storage, queues, and cron, deployed from git and free to self-host.",
			},
		],
		howToChoose: [
			{
				need: "Postgres, extensions, and SQL features",
				pick: "Stay on Supabase",
			},
			{ need: "Mobile SDKs and push notifications", pick: "Firebase" },
			{ need: "Open source with a similar feature list", pick: "Appwrite" },
			{ need: "The simplest thing to self-host", pick: "PocketBase" },
			{ need: "Realtime by default in TypeScript", pick: "Convex" },
			{ need: "Backend and app hosting together", pick: "Ploy" },
		],
		faq: [
			{
				question: "What is the best open-source alternative to Supabase?",
				answer:
					"Appwrite is the closest in scope, PocketBase is the simplest to run, and Ploy is the option that also hosts your app: an open-source serverless cloud with SQLite databases, auth, file storage, queues, and cron attached to each deployment.",
			},
			{
				question: "Is Ploy a replacement for Supabase?",
				answer:
					"Partly. Ploy covers a database, auth, file storage, and server-side code, and adds hosting, queues, cron, and workflows. Its databases are SQLite, so apps that rely on Postgres features such as row-level security or extensions should keep Supabase and can still host their frontend on Ploy.",
			},
			{
				question: "Which Supabase alternative does not pause free projects?",
				answer:
					"Self-hosted options never pause: PocketBase, Appwrite, and Ploy all run on your own server for free. On Ploy's managed cloud, apps scale to zero between requests and start again on the next one rather than being paused.",
			},
		],
		features: ["database", "auth", "file-storage", "workers"],
		compare: "supabase",
	},
	{
		slug: "firebase",
		competitor: "Firebase",
		competitorUrl: "https://firebase.google.com",
		metaTitle: "5 Firebase alternatives compared: open source and SQL",
		metaDescription:
			"Firebase alternatives compared honestly: Supabase, Appwrite, PocketBase, Convex, and Ploy. Open source, SQL instead of documents, self-hosting, and current pricing.",
		heading: "Firebase alternatives",
		intro:
			"The best Firebase alternatives are Supabase for a Postgres database with auth and storage, Appwrite for an open-source backend you can self-host, PocketBase for a single-file backend, Convex for realtime TypeScript apps, and Ploy for an open-source platform that hosts the app and its SQL database together. All five are open source; Firebase is not.",
		summary:
			"Five open-source backends for teams that want SQL, self-hosting, or a bill that is not per read and write.",
		goodAt: [
			"Mobile development: SDKs, push messaging, crash reporting, and analytics in one place.",
			"Realtime data sync with offline support.",
			"A free Spark plan that needs no payment method.",
		],
		whyLeave: [
			{
				title: "Lock-in",
				body: "Firebase is proprietary and cannot be self-hosted, and Firestore's data model and security rules do not transfer to another database.",
			},
			{
				title: "Per-operation billing",
				body: "Firestore is billed per document read, write, and delete beyond the free quota of 50,000 reads and 20,000 writes per day, which makes cost depend on query patterns.",
			},
			{
				title: "Server code needs the paid plan",
				body: "Cloud Functions are not available on the free Spark plan; they require the pay-as-you-go Blaze plan.",
			},
			{
				title: "Documents, not SQL",
				body: "Relational data, joins, and migrations are awkward in a document store.",
			},
		],
		options: [
			{
				platform: "supabase",
				bestFor:
					"The most common move: Postgres, auth, storage, and realtime with an open-source stack.",
			},
			{
				platform: "appwrite",
				bestFor:
					"Web and mobile apps that want Firebase-style SDKs on an open-source, self-hostable backend.",
			},
			{
				platform: "pocketbase",
				bestFor: "Small apps and prototypes on a single inexpensive server.",
			},
			{
				platform: "convex",
				bestFor:
					"Apps that rely on Firebase's realtime sync and want it with TypeScript end to end.",
			},
			{
				platform: "ploy",
				bestFor:
					"Web apps that want hosting, server-side code, a SQL database, auth, and file storage on one open-source platform, with server code on every plan.",
			},
		],
		howToChoose: [
			{ need: "Postgres and SQL", pick: "Supabase" },
			{ need: "Firebase-style SDKs, self-hosted", pick: "Appwrite" },
			{ need: "One binary on one server", pick: "PocketBase" },
			{ need: "Realtime sync in TypeScript", pick: "Convex" },
			{ need: "Hosting and backend from one git push", pick: "Ploy" },
			{
				need: "Native mobile SDKs and push messaging",
				pick: "Stay on Firebase",
			},
		],
		faq: [
			{
				question: "What is the best open-source alternative to Firebase?",
				answer:
					"Supabase is the most widely used open-source Firebase alternative, with Appwrite and PocketBase close behind. Ploy is the open-source choice when you also want the app hosted on the same platform, with SQLite databases, auth, file storage, and background jobs.",
			},
			{
				question: "Is there a self-hosted Firebase alternative?",
				answer:
					"Yes. Supabase and Appwrite self-host with Docker, PocketBase is a single binary, and Ploy runs the whole platform, including the runtime, databases, and dashboard, with Docker on your own infrastructure.",
			},
			{
				question: "Can Ploy replace Firebase for a web app?",
				answer:
					"For a web app, largely yes: Ploy provides hosting, server-side workers, SQLite databases, auth with email, passkeys, and social sign-in, and file storage. It does not provide native mobile SDKs, push messaging, or offline sync, which remain Firebase's strengths.",
			},
		],
		features: ["database", "auth", "file-storage", "self-hosting"],
		compare: "firebase",
	},
];

export const alternativesBySlug: Record<string, AlternativesEntry> =
	Object.fromEntries(alternatives.map((entry) => [entry.slug, entry]));
