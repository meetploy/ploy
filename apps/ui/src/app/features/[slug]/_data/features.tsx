import {
	BarChart3,
	Bot,
	CheckCircle2,
	Clock,
	Code,
	Database,
	FileCode,
	GitBranch,
	GitPullRequest,
	Globe,
	History,
	Key,
	ListTodo,
	Lock,
	MailWarning,
	Play,
	RefreshCw,
	Rocket,
	Search,
	Server,
	ShieldCheck,
	Sparkles,
	Table,
	Users,
	Workflow,
	Zap,
} from "lucide-react";

import type { ReactNode } from "react";

interface FeatureHighlight {
	icon: ReactNode;
	title: string;
	description: string;
}

interface CodeExample {
	title: string;
	description: string;
	filename: string;
	code: string;
}

interface FeatureInfo {
	title: string;
	tagline: string;
	description: string;
	demoTitle: string;
	icon: ReactNode;
	highlights: FeatureHighlight[];
	codeExample?: CodeExample;
}

export const featureData: Record<string, FeatureInfo> = {
	"auto-deploys": {
		title: "Push to Deploy",
		tagline: "Every push ships your agent",
		description:
			"Automatically deploy your applications whenever you push to your repository. Get instant preview deployments for every pull request with unique URLs, making collaboration and review seamless.",
		demoTitle: "Live Deployment Timeline",
		icon: <GitBranch className="h-10 w-10 text-emerald-500" />,
		highlights: [
			{
				icon: <GitPullRequest className="h-5 w-5 text-emerald-500" />,
				title: "Preview Deployments",
				description:
					"Every pull request gets its own unique deployment URL for easy review and testing.",
			},
			{
				icon: <RefreshCw className="h-5 w-5 text-emerald-500" />,
				title: "Instant Rollbacks",
				description:
					"Roll back to any previous deployment with a single click if something goes wrong.",
			},
			{
				icon: <Clock className="h-5 w-5 text-emerald-500" />,
				title: "Zero Downtime",
				description:
					"Deployments happen seamlessly with no downtime for your users.",
			},
			{
				icon: <CheckCircle2 className="h-5 w-5 text-emerald-500" />,
				title: "Build Caching",
				description:
					"Smart caching speeds up builds by reusing unchanged dependencies.",
			},
		],
		codeExample: {
			title: "Deployment Configuration",
			description:
				"Configure your deployments with a simple ploy.json file in your repository.",
			filename: "ploy.json",
			code: `{
  "builds": [
    {
      "src": "package.json",
      "use": "@ploy/next"
    }
  ],
  "routes": [
    { "src": "/(.*)", "dest": "/" }
  ],
  "env": {
    "NODE_ENV": "production"
  }
}`,
		},
	},
	workers: {
		title: "Agent Runtime",
		tagline: "Where your agents execute",
		description:
			"Run agent code on an isolate-based serverless runtime that starts in milliseconds and scales to zero between runs. Write familiar JavaScript and TypeScript, executed close to your users.",
		demoTitle: "Worker Code Example",
		icon: <Rocket className="h-10 w-10 text-orange-500" />,
		highlights: [
			{
				icon: <Globe className="h-5 w-5 text-orange-500" />,
				title: "Global Edge Network",
				description:
					"Your code runs in data centers worldwide, close to your users.",
			},
			{
				icon: <Zap className="h-5 w-5 text-orange-500" />,
				title: "Cold Start Free",
				description:
					"V8 isolates eliminate cold starts for consistently fast response times.",
			},
			{
				icon: <Server className="h-5 w-5 text-orange-500" />,
				title: "Scale to Zero",
				description: "Pay only for what you use - no idle server costs.",
			},
			{
				icon: <Code className="h-5 w-5 text-orange-500" />,
				title: "Standard APIs",
				description:
					"Use familiar Web APIs like fetch, Request, Response, and more.",
			},
		],
		codeExample: {
			title: "Worker Example",
			description:
				"Create API endpoints and agent tool handlers with a familiar fetch-based syntax.",
			filename: "src/index.ts",
			code: `export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/hello") {
      return Response.json({
        message: "Hello from the edge!",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};`,
		},
	},
	"static-sites": {
		title: "Agent Frontends",
		tagline: "Ship the UI in front of your agent",
		description:
			"Deploy static sites and single-page applications with instant global distribution. Your content is cached at edge locations worldwide for blazing-fast load times.",
		demoTitle: "Asset Distribution",
		icon: <FileCode className="h-10 w-10 text-blue-500" />,
		highlights: [
			{
				icon: <Globe className="h-5 w-5 text-blue-500" />,
				title: "Global CDN",
				description:
					"Assets are distributed to edge locations worldwide for minimal latency.",
			},
			{
				icon: <Zap className="h-5 w-5 text-blue-500" />,
				title: "Instant Invalidation",
				description: "Cache is automatically invalidated on new deployments.",
			},
			{
				icon: <FileCode className="h-5 w-5 text-blue-500" />,
				title: "Framework Support",
				description:
					"Works with React, Vue, Svelte, Astro, and any static site generator.",
			},
			{
				icon: <CheckCircle2 className="h-5 w-5 text-blue-500" />,
				title: "Custom Domains",
				description: "Connect your own domain with automatic SSL certificates.",
			},
		],
	},
	database: {
		title: "Memory & State",
		tagline: "Durable memory for every agent",
		description:
			"Managed SQLite databases that live close to your code. Use the built-in SQL editor to query your data, browse tables, track query performance with SQL Insights, and restore from automated backups.",
		demoTitle: "Database Explorer",
		icon: <Database className="h-10 w-10 text-purple-500" />,
		highlights: [
			{
				icon: <BarChart3 className="h-5 w-5 text-purple-500" />,
				title: "SQL Insights",
				description:
					"Track query performance, identify slow queries, and optimize your database.",
			},
			{
				icon: <History className="h-5 w-5 text-purple-500" />,
				title: "Automated Backups",
				description:
					"Point-in-time recovery and scheduled snapshots for data protection.",
			},
			{
				icon: <Table className="h-5 w-5 text-purple-500" />,
				title: "Table Browser",
				description:
					"Browse your database tables and view data with pagination.",
			},
			{
				icon: <Play className="h-5 w-5 text-purple-500" />,
				title: "SQL Editor",
				description:
					"Execute queries directly in the dashboard with syntax highlighting.",
			},
			{
				icon: <Sparkles className="h-5 w-5 text-purple-500" />,
				title: "AI Query Generation",
				description:
					"Describe what you want in natural language and let AI write the SQL.",
			},
			{
				icon: <Globe className="h-5 w-5 text-purple-500" />,
				title: "Edge Replication",
				description:
					"Read replicas at the edge for low-latency queries worldwide.",
			},
		],
		codeExample: {
			title: "Database Binding",
			description: "Access your database from Workers with a simple binding.",
			filename: "src/index.ts",
			code: `export default {
  async fetch(request, env) {
    const { results } = await env.DB
      .prepare("SELECT * FROM users")
      .all();

    return Response.json({ users: results });
  },
};`,
		},
	},
	queues: {
		title: "Queues",
		tagline: "Fan out tool calls and background work",
		description:
			"Process background jobs reliably with built-in retry logic, dead letter queues, and real-time monitoring. Perfect for sending emails, processing uploads, or any async task.",
		demoTitle: "Queue Dashboard",
		icon: <ListTodo className="h-10 w-10 text-amber-500" />,
		highlights: [
			{
				icon: <RefreshCw className="h-5 w-5 text-amber-500" />,
				title: "Automatic Retries",
				description:
					"Failed messages are automatically retried with configurable backoff.",
			},
			{
				icon: <MailWarning className="h-5 w-5 text-amber-500" />,
				title: "Dead Letter Queue",
				description:
					"Messages that fail all retries are moved to a DLQ for inspection.",
			},
			{
				icon: <Search className="h-5 w-5 text-amber-500" />,
				title: "Message Inspection",
				description: "View message payloads and track status in real-time.",
			},
			{
				icon: <Zap className="h-5 w-5 text-amber-500" />,
				title: "High Throughput",
				description:
					"Process thousands of messages per second with automatic scaling.",
			},
		],
		codeExample: {
			title: "Queue Consumer",
			description: "Send and process queue messages in your Worker.",
			filename: "src/index.ts",
			code: `export default {
  async fetch(request, env) {
    await env.TASKS.send({
      task: "send-email",
      to: "user@example.com",
    });
    return Response.json({ queued: true });
  },

  async message(event) {
    console.log("Processing:", event.payload);
  },
};`,
		},
	},
	workflows: {
		title: "Durable Workflows",
		tagline: "Agent runs that survive failure",
		description:
			"Build complex, long-running workflows that survive failures. Each step is tracked, with automatic retries and the ability to resume from where you left off.",
		demoTitle: "Workflow Executions",
		icon: <Workflow className="h-10 w-10 text-pink-500" />,
		highlights: [
			{
				icon: <CheckCircle2 className="h-5 w-5 text-pink-500" />,
				title: "Durable Execution",
				description:
					"Workflows survive server restarts and failures automatically.",
			},
			{
				icon: <Clock className="h-5 w-5 text-pink-500" />,
				title: "Step Tracking",
				description:
					"Monitor progress with detailed step-by-step execution logs.",
			},
			{
				icon: <RefreshCw className="h-5 w-5 text-pink-500" />,
				title: "Automatic Retries",
				description:
					"Failed steps are automatically retried with exponential backoff.",
			},
			{
				icon: <Play className="h-5 w-5 text-pink-500" />,
				title: "Manual Triggers",
				description: "Start workflows manually or automatically from events.",
			},
		],
		codeExample: {
			title: "Workflow Definition",
			description: "Define multi-step workflows with automatic durability.",
			filename: "src/index.ts",
			code: `export default {
  async fetch(request, env) {
    const { executionId } = await env.FLOW
      .trigger({ userId: "123" });
    return Response.json({ executionId });
  },

  workflows: {
    onboarding: {
      handler: async ({ input, step }) => {
        await step.run("welcome", async () => {
          return { sent: true };
        });
      },
    },
  },
};`,
		},
	},
	ai: {
		title: "AI Integration",
		tagline: "Models available to every worker",
		description:
			"Leverage AI capabilities directly in your workflow. Generate SQL queries from natural language, get intelligent suggestions, and automate complex tasks with built-in AI features.",
		demoTitle: "AI-Powered Features",
		icon: <Bot className="h-10 w-10 text-cyan-500" />,
		highlights: [
			{
				icon: <Sparkles className="h-5 w-5 text-cyan-500" />,
				title: "SQL Generation",
				description:
					"Describe what data you need and AI writes the SQL query for you.",
			},
			{
				icon: <Code className="h-5 w-5 text-cyan-500" />,
				title: "Schema Aware",
				description:
					"AI understands your database schema for accurate query generation.",
			},
			{
				icon: <Search className="h-5 w-5 text-cyan-500" />,
				title: "Query Explanation",
				description: "Get plain-English explanations of complex SQL queries.",
			},
			{
				icon: <Zap className="h-5 w-5 text-cyan-500" />,
				title: "Fast & Accurate",
				description:
					"Powered by state-of-the-art language models for reliable results.",
			},
		],
	},
	auth: {
		title: "Auth",
		tagline: "Managed user authentication",
		description:
			"Add user authentication to your applications with a single configuration. Ploy Auth handles user accounts, secure password hashing, session management, and provides pre-built React components for sign-in and sign-up flows.",
		demoTitle: "Authentication Dashboard",
		icon: <Lock className="h-10 w-10 text-rose-500" />,
		highlights: [
			{
				icon: <ShieldCheck className="h-5 w-5 text-rose-500" />,
				title: "Secure by Default",
				description:
					"PBKDF2 password hashing with 100,000 iterations and per-project JWT secrets.",
			},
			{
				icon: <Key className="h-5 w-5 text-rose-500" />,
				title: "Session Tokens",
				description:
					"Secure httpOnly cookie-based sessions with 7-day expiry and revocation support.",
			},
			{
				icon: <Code className="h-5 w-5 text-rose-500" />,
				title: "React Components",
				description:
					"Pre-built SignInForm and SignUpForm components with dark mode support.",
			},
			{
				icon: <Users className="h-5 w-5 text-rose-500" />,
				title: "User Metadata",
				description:
					"Store custom user data like name, company, and plan during signup.",
			},
		],
		codeExample: {
			title: "Auth Configuration",
			description: "Enable auth with a single line in your ploy.yaml file.",
			filename: "ploy.yaml",
			code: `kind: dynamic
build: pnpm build
out: dist
auth:
  binding: AUTH_DB`,
		},
	},
};
