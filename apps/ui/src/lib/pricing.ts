import type { FaqItem } from "@/lib/faq";

export interface PricingPlan {
	name: string;
	description: string;
	price: { monthly: string; annual: string };
	features: string[];
	popular: boolean;
}

/** Single source of truth for the pricing page, /pricing.md, and /llms.txt. */
export const PRICING_PLANS: PricingPlan[] = [
	{
		name: "Self-Host",
		description: "Run the whole platform on your own infrastructure",
		price: { monthly: "Free", annual: "Free" },
		features: [
			"100% free forever",
			"Full control over your data",
			"Host on your infrastructure",
			"No usage limits",
			"Community support",
			"Regular updates",
		],
		popular: false,
	},
	{
		name: "Free",
		description: "Ship your first agent and see how it behaves",
		price: { monthly: "$0", annual: "$0" },
		features: [
			"Up to 3 repositories",
			"1 concurrent deployment",
			"Basic usage limits",
			"Standard bandwidth",
			"3-day data retention",
			"Community support",
		],
		popular: false,
	},
	{
		name: "Pro",
		description: "Agents running in production for real users",
		price: { monthly: "$10", annual: "$100" },
		features: [
			"Unlimited repositories",
			"Higher concurrency limits",
			"Custom domains",
			"Advanced analytics",
			"90-day data retention",
			"Priority support",
		],
		popular: true,
	},
	{
		name: "Enterprise",
		description: "Dedicated infrastructure, security review, and SLAs",
		price: { monthly: "Custom", annual: "Custom" },
		features: [
			"Everything in Pro",
			"Advanced security features",
			"Custom integrations",
			"On-boarding assistance",
			"Custom data retention, unlimited when self-hosted",
			"24/7 premium support",
		],
		popular: false,
	},
];

export const ANNUAL_DISCOUNT_PERCENT = 20;

/** Date the limits and answers below were last checked against the docs. */
export const PRICING_REVIEWED = "2026-11-18";

export const PLAN_LIMIT_COLUMNS = ["Limit", "Free", "Pro", "Enterprise"];

/**
 * Per-plan limits on the managed cloud, mirrored from the docs (Workers → CPU
 * limits, Queues, Workflows, Cron). Self-hosted installs have no plan limits.
 */
export const PLAN_LIMITS: string[][] = [
	["Repositories", "3", "Unlimited", "Unlimited"],
	["Custom domains", "Not included", "Included", "Included"],
	["Data retention", "3 days", "90 days", "1 year, configurable"],
	["CPU time per HTTP request", "1 s", "30 s", "5 min"],
	["CPU time per queue message", "5 s", "30 s", "5 min"],
	["CPU time per timer fire", "5 s", "30 s", "5 min"],
	["CPU time per cron run", "10 s", "5 min", "15 min"],
	["CPU time per workflow step", "15 s", "5 min", "15 min"],
	["Queue messages processed at once, per project", "2", "10", "25"],
	["Workflow executions at once, per project", "2", "10", "25"],
	["Cron triggers running at once, per project", "1", "2", "5"],
	["Worker bundle size", "63 MiB", "63 MiB", "63 MiB"],
];

export const pricingFaq: FaqItem[] = [
	{
		question: "How much does Ploy cost?",
		answer:
			"Ploy is free to self-host and has a free managed tier. The managed Pro plan costs $10 per month per organization, or $100 billed annually, and Enterprise pricing is quoted per organization. Self-hosting has no licence fee and no usage limits because you supply the infrastructure.",
	},
	{
		question: "Is Ploy free?",
		answer:
			"Yes, in two ways. The whole platform is open source under AGPLv3 and free to run on your own servers, and the managed cloud has a Free plan with up to 3 repositories, 1 concurrent deployment, and 3-day data retention. No credit card is required to start.",
	},
	{
		question: "What does the Pro plan add?",
		answer:
			"Pro adds unlimited repositories, custom domains, higher concurrency, advanced analytics, 90-day data retention, and priority support. Runtime limits rise too: 30 seconds of CPU time per HTTP request instead of 1 second, 5 minutes per cron run and workflow step, and 10 queue messages or workflow executions at once per project instead of 2.",
	},
	{
		question: "Is Ploy priced per seat?",
		answer:
			"No. The Pro plan is $10 per month for the organization, not per member, so adding teammates does not change the bill.",
	},
	{
		question: "Do databases, queues, cron, and workflows cost extra?",
		answer:
			"No. SQLite databases, queues, cron triggers, durable workflows, state, file storage, and auth are part of every plan, including Free and self-hosted. Plans differ in limits such as CPU time and concurrency, not in which services you can use.",
	},
	{
		question: "What are the limits on the Free plan?",
		answer:
			"The Free plan allows up to 3 repositories and 1 concurrent deployment, with 3-day data retention. Each HTTP request can use 1 second of CPU time, a cron run 10 seconds, and a workflow step 15 seconds; time spent waiting on a database query or a fetch does not count. A project processes 2 queue messages and 2 workflow executions at once.",
	},
	{
		question: "What does it cost to self-host Ploy?",
		answer:
			"Nothing for the software. Ploy is open source under AGPLv3 with no licence fee and no usage limits. You pay only for the machines you run it on: the docs list Docker, 2 GB of RAM or more (4 GB or more for production), and 10 GB of disk as the starting point.",
	},
	{
		question: "Can I move between self-hosted Ploy and the managed cloud?",
		answer:
			"Yes. The managed cloud runs the same open-source code, so a project described by a ploy.yaml deploys to either one without a rewrite.",
	},
];
