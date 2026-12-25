import {
	ArrowUpRight,
	Check,
	FileCode2,
	KeyRound,
	Lock,
	ServerCog,
	ShieldCheck,
	Users,
} from "lucide-react";
import Link from "next/link";

import { PRICING_PLANS } from "@/lib/pricing";

import { DEPLOYMENT_MODELS } from "./deployment-models";

function SectionHeader({
	eyebrow,
	title,
	description,
}: {
	eyebrow: string;
	title: string;
	description?: string;
}) {
	return (
		<div className="mb-12 max-w-3xl">
			<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
				{eyebrow}
			</p>
			<h2 className="text-balance text-3xl font-bold tracking-tight md:text-4xl">
				{title}
			</h2>
			{description && (
				<p className="mt-4 text-lg leading-relaxed text-muted-foreground">
					{description}
				</p>
			)}
		</div>
	);
}

export function DeploymentModelsSection() {
	return (
		<section
			id="deployment"
			className="mx-auto max-w-7xl scroll-mt-24 px-6 py-24"
		>
			<SectionHeader
				eyebrow="Deployment models"
				title="Pick where it runs. Change your mind later."
				description="Every model runs the same open-source platform, so moving a project from our cloud to yours is a migration, not a rewrite."
			/>
			<div className="grid grid-cols-1 border-l border-t border-border lg:grid-cols-3">
				{DEPLOYMENT_MODELS.map((model, index) => (
					<article
						key={model.id}
						className={`relative flex flex-col border-b border-r border-border p-8 ${model.id === "dedicated" ? "bg-muted/40" : ""}`}
					>
						<span className="mb-8 font-mono text-xs tabular-nums text-muted-foreground/60">
							{String(index + 1).padStart(2, "0")}
						</span>
						<h3 className="text-xl font-semibold">{model.name}</h3>
						<p className="mt-2 text-sm text-muted-foreground">
							{model.tagline}
						</p>
						<ul className="mt-8 flex-1 space-y-3 text-sm">
							{model.points.map((point) => (
								<li key={point} className="flex gap-3">
									<Check className="mt-0.5 size-4 shrink-0 text-emerald-500" />
									<span>{point}</span>
								</li>
							))}
						</ul>
						<dl className="mt-8 grid grid-cols-2 gap-4 border-t border-border pt-6 text-xs">
							<div>
								<dt className="font-semibold uppercase tracking-widest text-muted-foreground">
									Operated by
								</dt>
								<dd className="mt-1 text-sm">{model.operatedBy}</dd>
							</div>
							<div>
								<dt className="font-semibold uppercase tracking-widest text-muted-foreground">
									Tenancy
								</dt>
								<dd className="mt-1 text-sm">{model.tenancy}</dd>
							</div>
						</dl>
					</article>
				))}
			</div>
		</section>
	);
}

const securityItems = [
	{
		icon: ShieldCheck,
		title: "Isolated runtimes",
		description:
			"Every deployment runs in its own isolated worker, and code an agent wrote runs in a sandbox with its own filesystem.",
	},
	{
		icon: KeyRound,
		title: "Encrypted secrets",
		description:
			"Environment variables are encrypted at rest. Model credentials are managed per deployment, so agents never carry provider keys.",
	},
	{
		icon: Users,
		title: "Role-based control",
		description:
			"Only owners and admins can delete resources, reset databases, move projects, or manage members, enforced on the server.",
	},
	{
		icon: Lock,
		title: "Data residency",
		description:
			"Self-host to keep prompts, traces, and agent state in your own database when procurement rules out a managed vendor.",
	},
	{
		icon: ServerCog,
		title: "Your network, your rules",
		description:
			"Self-hosted Ploy runs behind your own firewall, reverse proxy, and DNS, next to the systems it needs to reach.",
	},
	{
		icon: FileCode2,
		title: "Source you can audit",
		description:
			"The platform is open source. Your security team reads the code that runs your workloads, not a whitepaper about it.",
	},
];

export function SecuritySection() {
	return (
		<section className="border-t border-border">
			<div className="mx-auto max-w-7xl px-6 py-24">
				<SectionHeader
					eyebrow="Security & control"
					title="Built for the security questionnaire"
					description="The answers your security team asks for first, backed by code they can read."
				/>
				<div className="grid grid-cols-1 border-l border-t border-border sm:grid-cols-2 lg:grid-cols-3">
					{securityItems.map((item) => {
						const Icon = item.icon;
						return (
							<div
								key={item.title}
								className="border-b border-r border-border p-8"
							>
								<Icon className="mb-6 size-5 text-muted-foreground" />
								<h3 className="text-base font-semibold">{item.title}</h3>
								<p className="mt-2 text-sm leading-relaxed text-muted-foreground">
									{item.description}
								</p>
							</div>
						);
					})}
				</div>
			</div>
		</section>
	);
}

const steps = [
	{
		title: "Intro call",
		description:
			"Walk us through your workloads, your constraints, and where they need to run.",
	},
	{
		title: "Architecture & security review",
		description:
			"We map your requirements to a deployment model and answer your security team's questions.",
	},
	{
		title: "Pilot",
		description:
			"Move one real workload with onboarding help from the engineers who build Ploy.",
	},
	{
		title: "Production",
		description:
			"Sign the contract, SLA, and DPA, then go live with 24/7 premium support.",
	},
];

const enterprisePlan = PRICING_PLANS.find((plan) => plan.name === "Enterprise");

export function EngagementSection() {
	return (
		<section className="border-t border-border">
			<div className="mx-auto grid max-w-7xl grid-cols-1 gap-16 px-6 py-24 lg:grid-cols-[1.4fr_1fr]">
				<div>
					<SectionHeader
						eyebrow="How it works"
						title="From first call to production"
					/>
					<ol className="border-l border-border">
						{steps.map((step, index) => (
							<li key={step.title} className="relative pb-10 pl-8 last:pb-0">
								<span className="absolute -left-px top-0 h-6 w-px bg-foreground" />
								<span className="font-mono text-xs tabular-nums text-muted-foreground/60">
									{String(index + 1).padStart(2, "0")}
								</span>
								<h3 className="mt-1 text-lg font-semibold">{step.title}</h3>
								<p className="mt-1 max-w-lg text-sm leading-relaxed text-muted-foreground">
									{step.description}
								</p>
							</li>
						))}
					</ol>
				</div>

				{enterprisePlan && (
					<aside className="h-fit border border-border bg-muted/30 p-8 lg:mt-24">
						<p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							Enterprise plan
						</p>
						<p className="mt-4 text-4xl font-bold tracking-tight">
							{enterprisePlan.price.monthly}
						</p>
						<p className="mt-2 text-sm text-muted-foreground">
							{enterprisePlan.description}. Quoted per organization.
						</p>
						<ul className="mt-8 space-y-3 text-sm">
							{enterprisePlan.features.map((feature) => (
								<li key={feature} className="flex gap-3">
									<Check className="mt-0.5 size-4 shrink-0 text-emerald-500" />
									<span>{feature}</span>
								</li>
							))}
						</ul>
					</aside>
				)}
			</div>
		</section>
	);
}

const documents = [
	{
		title: "Terms of Use",
		description: "The agreement that governs the hosted platform.",
		href: "/legal/terms",
	},
	{
		title: "Privacy Policy",
		description: "What we collect, why, and how long we keep it.",
		href: "/legal/privacy",
	},
	{
		title: "Sub-processors",
		description:
			"Every third party that processes data for the hosted Service.",
		href: "/legal/sub-processors",
	},
	{
		title: "DPA, MSA & SLA",
		description:
			"Ask us for a DPA. MSA and SLA come with your Enterprise contract.",
		href: "#contact",
	},
];

export function ProcurementSection() {
	return (
		<section className="border-t border-border">
			<div className="mx-auto max-w-7xl px-6 py-24">
				<SectionHeader
					eyebrow="Procurement"
					title="Paperwork, ready before you ask"
				/>
				<div className="grid grid-cols-1 border-l border-t border-border sm:grid-cols-2 lg:grid-cols-4">
					{documents.map((document) => (
						<Link
							key={document.title}
							href={document.href}
							prefetch={true}
							className="group flex flex-col border-b border-r border-border p-6 transition-colors hover:bg-muted/50"
						>
							<span className="flex items-center justify-between gap-2 text-sm font-semibold">
								{document.title}
								<ArrowUpRight className="size-3.5 text-muted-foreground transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
							</span>
							<span className="mt-2 text-sm leading-relaxed text-muted-foreground">
								{document.description}
							</span>
						</Link>
					))}
				</div>
			</div>
		</section>
	);
}
