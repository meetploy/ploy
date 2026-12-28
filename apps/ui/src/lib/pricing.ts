import type { FaqItem } from "@/lib/faq";

export interface PricingPlan {
	name: string;
	description: string;
	price: string;
	/** The price is charged every month, so it renders with a "/month" suffix. */
	perMonth?: boolean;
	features: string[];
	popular: boolean;
}

/** How an account starts on the managed cloud, as the docs describe it (Sign up and free trial). */
export const TRIAL_TERMS =
	"New accounts add a card at sign-up and get 7 days of Pro free. Cancel before the trial ends and nothing is charged.";

export const AI_USAGE_TERMS =
	"The AI gateway is part of the Pro plan. A price for model usage is not published yet.";

/** Single source of truth for the pricing page, /pricing.md, and /llms.txt. */
export const PRICING_PLANS: PricingPlan[] = [
	{
		name: "Self-Host",
		description: "Run the whole platform on your own infrastructure",
		price: "Free",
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
		description:
			"Small projects, once you cancel the trial or join with an invite code",
		price: "$0",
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
		price: "$10",
		perMonth: true,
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
		price: "Custom",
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

/** Date the limits and answers below were last checked against the docs. */
export const PRICING_REVIEWED = "2026-12-25";

export const PLAN_LIMIT_COLUMNS = ["Limit", "Free", "Pro", "Enterprise"];

/**
 * Per-plan limits on the managed cloud, mirrored from the docs (Workers → CPU
 * limits, Queues, Workflows, Cron). Self-hosted installs have no plan limits.
 */
export const PLAN_LIMITS: string[][] = [
	["Repositories", "3", "Unlimited", "Unlimited"],
	["AI gateway", "Not included", "Included", "Included"],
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
			"Ploy is free to self-host. On the managed cloud, Pro costs $10 per month per organization after a 7-day free trial, and Enterprise pricing is quoted per organization. Self-hosting has no licence fee and no usage limits because you supply the infrastructure.",
	},
	{
		question: "Is Ploy free?",
		answer:
			"Self-hosting is: the whole platform is open source under AGPLv3 and free to run on your own servers, and it never asks for a card. The managed cloud starts with a 7-day free trial of Pro. You add a card at sign-up, nothing is charged until the trial ends, and if you cancel before that you are never charged and the organization moves to the Free plan.",
	},
	{
		question: "Do I need a credit card to sign up?",
		answer:
			"On the managed cloud, yes. You add a card during sign-up and the 7-day Pro trial starts; $10 per month is charged from the day it ends. Three cases need no card: an invite code, an invitation to a team whose organization already has a subscription, and a self-hosted install.",
	},
	{
		question: "What does the Pro plan add?",
		answer:
			"Pro adds unlimited repositories, custom domains, the AI gateway, higher concurrency, advanced analytics, 90-day data retention, and priority support. Runtime limits rise too: 30 seconds of CPU time per HTTP request instead of 1 second, 5 minutes per cron run and workflow step, and 10 queue messages or workflow executions at once per project instead of 2. A price for model usage is not published yet.",
	},
	{
		question: "Is Ploy priced per seat?",
		answer:
			"No. The Pro plan is $10 per month for the organization, not per member, so adding teammates does not change the bill.",
	},
	{
		question: "Do databases, queues, cron, and workflows cost extra?",
		answer:
			"No. SQLite databases, queues, cron triggers, durable workflows, state, file storage, and auth are part of every plan, including Free and self-hosted, and none of them has a meter of its own. Custom domains and the AI gateway need Pro or Enterprise on the managed cloud. A price for model usage is not published yet.",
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
