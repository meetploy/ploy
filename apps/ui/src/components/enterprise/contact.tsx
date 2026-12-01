"use client";

import { ArrowRight, CalendarDays, Mail } from "lucide-react";

import { TrackedLink } from "@/components/shared/tracked-link";
import { useAppConfig } from "@/lib/config";

import { Button } from "@meetploy/storybook";

const agenda = [
	"Where it needs to run: our cloud, dedicated, or yours",
	"The workloads you plan to move, and their traffic",
	"Your security, compliance, and procurement requirements",
];

export function EnterpriseContact() {
	const { bookCallUrl } = useAppConfig();
	const external = !bookCallUrl.startsWith("mailto:");

	return (
		<section id="contact" className="scroll-mt-24 border-t border-border">
			<div className="mx-auto grid max-w-7xl grid-cols-1 gap-12 px-6 py-24 lg:grid-cols-2 lg:gap-16">
				<div>
					<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
						Book a call
					</p>
					<h2 className="text-balance text-3xl font-bold tracking-tight md:text-4xl">
						Talk to the team that builds Ploy
					</h2>
					<p className="mt-4 max-w-xl text-lg leading-relaxed text-muted-foreground">
						Tell us what you are running and where it has to live. We will come
						back with a deployment model, a pilot plan, and a quote.
					</p>
					<ul className="mt-10 space-y-4 border-l border-border pl-6 text-sm">
						{agenda.map((item, index) => (
							<li key={item} className="flex gap-3">
								<span className="font-mono text-xs tabular-nums text-muted-foreground/60">
									{String(index + 1).padStart(2, "0")}
								</span>
								<span>{item}</span>
							</li>
						))}
					</ul>
				</div>

				<div className="flex flex-col justify-between border border-border bg-muted/30">
					<div className="p-8">
						<CalendarDays className="mb-6 size-6 text-muted-foreground" />
						<h3 className="text-xl font-semibold">Schedule a call</h3>
						<p className="mt-2 text-sm leading-relaxed text-muted-foreground">
							Pick a time that suits you and bring your questions, your
							architecture, and your security requirements.
						</p>
						<Button
							size="lg"
							className="mt-8 w-full sm:w-auto"
							render={
								<TrackedLink
									href={bookCallUrl}
									location="enterprise"
									linkText="Book a call"
									target={external ? "_blank" : undefined}
									rel={external ? "noopener noreferrer" : undefined}
								/>
							}
						>
							Book a call
							<ArrowRight data-icon="inline-end" />
						</Button>
					</div>
					<a
						href="mailto:contact@meetploy.com"
						className="flex items-center gap-3 border-t border-border p-6 text-sm transition-colors hover:bg-muted/60"
					>
						<Mail className="size-4 text-muted-foreground" />
						<span className="text-muted-foreground">Prefer email?</span>
						<span className="font-medium">contact@meetploy.com</span>
					</a>
				</div>
			</div>
		</section>
	);
}
