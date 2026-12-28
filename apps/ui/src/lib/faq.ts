export interface FaqItem {
	question: string;
	answer: string;
}

/**
 * Answers lead with a direct response so they can be quoted standalone — by a
 * search snippet, an AI answer engine, or the FAQPage schema built from this
 * same array.
 */
export const faqItems: FaqItem[] = [
	{
		question: "What can I deploy on Ploy?",
		answer:
			"Websites, apps, and AI agents. Ploy runs Next.js, Vite, and TanStack Start apps, static sites, and plain TypeScript workers, plus agents built with the Ploy Agent SDK or your own code. A ploy.yaml in the repository describes the build and the resources the project needs, and every push builds and deploys it: the production branch goes live, every other branch gets its own preview URL.",
	},
	{
		question: "What does agent-first mean?",
		answer:
			"Two things. Coding agents can operate Ploy themselves: one setup prompt installs the CLI, and from the terminal an agent can create a project, push, read logs, query a database, and set secrets, with JSON output where it needs to parse the result. And Ploy has what an agent needs to run in production: durable workflows, queues, sandboxes, model access, and schedules. Neither requires you to use AI: a plain website deploys the same way.",
	},
	{
		question: "How is Ploy different from Vercel or Netlify?",
		answer:
			"Ploy is an open-source deployment platform with the backend included: databases, queues, crons, durable workflows, state, file storage, sandboxes, auth, and model access ship with every project, and you can self-host it for free. The managed cloud adds email. Vercel and Netlify focus on hosting request/response frontends on proprietary platforms, with the backend left to add-ons. That difference matters most for apps with real backends and for agents, which run long, call tools, hold state, and fail halfway through.",
	},
	{
		question: "Can Ploy run crons and send email?",
		answer:
			"Yes. Crons work on the managed cloud and when you self-host: they are named schedules in ploy.yaml with up to one-second precision, evaluated in UTC. Email is part of the managed cloud. Workers send email from your own domain or a ploy.email address and receive it in an email() handler that can reply or forward. Sending is enabled per organization after a manual review; a receive-only inbox needs no approval.",
	},
	{
		question: "What happens when a job fails halfway through?",
		answer:
			"In a workflow, only the step that failed runs again, three times by default with exponential backoff, and the steps before it are not repeated. In a queue, a message whose handler throws is delivered up to three times, then moved to a dead-letter state with its last error. Both are visible in the dashboard, and Ploy can email you about them once you turn on error alerts.",
	},
	{
		question: "Do I need a GitHub account?",
		answer:
			"No. Connect a GitHub repository, or create a Ploy Git repository hosted by Ploy and push to it with any git client from a laptop, a CI job, or an AI agent. Both sources get production and preview deployments, and you can move a project between them with its history intact.",
	},
	{
		question: "Can an agent run longer than a normal serverless function?",
		answer:
			"Yes. Long runs belong in a workflow rather than a request handler. A workflow is made of steps, and each step is durably persisted as it completes. If a step throws, only that step retries — three times with exponential backoff by default, configurable per workflow — and the work before it is not repeated. Every step of a run is inspectable in the dashboard.",
	},
	{
		question: "Is it safe to execute code my agent generated?",
		answer:
			"Run it in a sandbox. Sandboxes are isolated, long-lived environments with their own filesystem, where your worker can run shell commands, clone repositories, and stream output. Each sandbox is addressed by id, so you can keep one alive across requests for a single agent session or start a fresh one per task.",
	},
	{
		question: "Which models can I call from a Ploy agent?",
		answer:
			"Add ai: true to your ploy.yaml and your worker receives an env.AI binding, which you call with env.AI.run(model, inputs). The binding is OpenAI-compatible, so an existing SDK works too — point it at the base URL and token that Ploy injects. Those credentials are managed per deployment, so your agents never carry their own provider keys.",
	},
	{
		question: "Can we run Ploy inside our own infrastructure?",
		answer:
			"Yes. Ploy is open source and self-hostable on bare metal, AWS, GCP, Azure, or anywhere you run containers. Prompts, traces, and agent state stay in your own database, which matters when data residency or procurement rules out a managed vendor. The managed cloud runs the same code, so moving between them is not a rewrite.",
	},
	{
		question: "How much does Ploy cost?",
		answer:
			"Self-hosting is free and open source forever. The managed cloud starts with a 7-day free trial of the Pro plan: you add a card at sign-up and nothing is charged until the trial ends. Pro is then $10 per month per organization with custom domains, higher concurrency, and 90-day retention. Cancel before the trial ends and the organization moves to the Free plan, for prototypes and side projects. Enterprise adds dedicated infrastructure, SLAs, and volume pricing.",
	},
];

export const enterpriseFaqItems: FaqItem[] = [
	{
		question: "Can we run Ploy entirely inside our own cloud account?",
		answer:
			"Yes. The whole platform is open source under AGPLv3 and runs on bare metal, AWS, GCP, Azure, or anywhere you run containers: the dashboard, the API, the builder, the runtime, databases, queues, and storage. Code, environment variables, databases, and logs stay on infrastructure you control, and we support the installation on an Enterprise plan.",
	},
	{
		question: "What is the difference between dedicated and self-hosted?",
		answer:
			"Dedicated means Ploy operates single-tenant infrastructure for your organization, so you get isolation without running anything yourself. Self-hosted means you operate the platform in your own environment with our support. Both run the same code as the managed cloud, so you can start on one and move to another without rewriting your projects.",
	},
	{
		question: "Can you help with our security review?",
		answer:
			"Yes. Book a call and we will walk your security team through the architecture, the sub-processor list, and the source code itself. A data processing addendum, master services agreement, and service-level agreement can be signed as part of the Enterprise contract.",
	},
	{
		question: "How is Enterprise priced?",
		answer:
			"Enterprise pricing is quoted per organization, based on the deployment model, expected usage, and the support level you need. Self-hosting the open-source platform without a contract stays free, with no usage limits.",
	},
	{
		question: "What support do Enterprise customers get?",
		answer:
			"Enterprise includes 24/7 premium support, onboarding assistance for your first projects, and custom integrations. Data retention is custom on our cloud, and unlimited when you self-host: keep logs and data for as long as you need them.",
	},
];
