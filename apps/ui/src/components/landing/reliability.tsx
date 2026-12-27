import { ArrowRight, BellRing, Check, X } from "lucide-react";
import Link from "next/link";

import { SectionHeading } from "./section-heading";

type Attempt = "failed" | "ok";

function AttemptMark({ attempt }: { attempt: Attempt }) {
	const Icon = attempt === "ok" ? Check : X;
	return (
		<span
			className={`inline-flex size-7 items-center justify-center border ${
				attempt === "ok"
					? "border-emerald-600/40 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400"
					: "border-destructive/40 bg-destructive/10 text-destructive"
			}`}
		>
			<Icon aria-hidden className="size-3.5" />
			<span className="sr-only">
				{attempt === "ok" ? "Succeeded" : "Failed"}
			</span>
		</span>
	);
}

const workflowSteps: { name: string; attempts: Attempt[]; note: string }[] = [
	{
		name: "save",
		attempts: ["ok"],
		note: "Result saved. It will not run again.",
	},
	{
		name: "draft",
		attempts: ["failed", "failed", "ok"],
		note: "The model timed out twice. The third try worked.",
	},
	{
		name: "send",
		attempts: ["ok"],
		note: "Runs once, with the saved draft.",
	},
];

const deliveries: { name: string; attempt: Attempt; note: string }[] = [
	{
		name: "Delivery 1",
		attempt: "failed",
		note: "Tried again after 1 second.",
	},
	{
		name: "Delivery 2",
		attempt: "failed",
		note: "Tried again after 2 seconds, or a delay you choose.",
	},
	{
		name: "Delivery 3",
		attempt: "failed",
		note: "Set aside with its last error, so nothing disappears.",
	},
];

const rowClassName =
	"grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-x-4 gap-y-2 px-5 py-4";
const linkClassName =
	"mt-6 inline-flex items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline";

export function Reliability() {
	return (
		<section className="border-t border-border py-16 md:py-24">
			<div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
				<SectionHeading title="Plan for the step that fails">
					APIs time out, model calls fail, and servers restart. Workflows and
					queues record progress as they go, so you pay for a failure with one
					retry instead of starting over.
				</SectionHeading>

				<div className="grid gap-16 lg:grid-cols-2">
					<div className="min-w-0">
						<h3 className="text-xl font-bold tracking-tight">Workflows</h3>
						<p className="mt-3 text-pretty leading-relaxed text-muted-foreground lg:min-h-[4.875rem]">
							For work with several steps that depend on each other. Each step
							is saved when it finishes and retried up to three times by
							default. A workflow can also sleep for days without using any
							compute.
						</p>
						<div className="mt-8 border border-border">
							<p className="border-b border-border bg-muted/40 px-5 py-2.5 font-mono text-xs text-muted-foreground">
								answer_ticket
							</p>
							<ol className="divide-y divide-border">
								{workflowSteps.map((step) => (
									<li key={step.name} className={rowClassName}>
										<span className="font-mono text-[0.8125rem]">
											{step.name}
										</span>
										<span className="flex gap-1.5">
											{step.attempts.map((attempt, index) => (
												<AttemptMark key={index} attempt={attempt} />
											))}
										</span>
										<span className="col-start-2 text-sm text-muted-foreground">
											{step.note}
										</span>
									</li>
								))}
							</ol>
							<p className="flex items-center gap-2 border-t border-border px-5 py-4 text-sm font-medium">
								<Check
									aria-hidden
									className="size-4 text-emerald-700 dark:text-emerald-400"
								/>
								Reply sent, ticket saved once
							</p>
						</div>
						<Link href="/features/workflows" className={linkClassName}>
							Durable workflows
							<ArrowRight className="size-3.5" />
						</Link>
					</div>

					<div className="min-w-0">
						<h3 className="text-xl font-bold tracking-tight">Queues</h3>
						<p className="mt-3 text-pretty leading-relaxed text-muted-foreground lg:min-h-[4.875rem]">
							For work a visitor should not wait for. Messages are stored before
							your request returns and delivered at least once. A burst waits
							its turn instead of slowing down your site.
						</p>
						<div className="mt-8 border border-border">
							<p className="border-b border-border bg-muted/40 px-5 py-2.5 font-mono text-xs text-muted-foreground">
								digests
							</p>
							<ol className="divide-y divide-border">
								{deliveries.map((delivery) => (
									<li key={delivery.name} className={rowClassName}>
										<span className="text-[0.8125rem]">{delivery.name}</span>
										<span>
											<AttemptMark attempt={delivery.attempt} />
										</span>
										<span className="col-start-2 text-sm text-muted-foreground">
											{delivery.note}
										</span>
									</li>
								))}
							</ol>
							<p className="flex items-center gap-2 border-t border-border px-5 py-4 text-sm font-medium">
								<BellRing aria-hidden className="size-4 text-destructive" />
								Error alert raised for your team
							</p>
						</div>
						<Link href="/features/queues" className={linkClassName}>
							Queues
							<ArrowRight className="size-3.5" />
						</Link>
					</div>
				</div>
			</div>
		</section>
	);
}
