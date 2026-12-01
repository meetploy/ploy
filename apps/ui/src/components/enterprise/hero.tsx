"use client";

import { Building2 } from "lucide-react";
import Link from "next/link";

import { Button, Tag } from "@meetploy/storybook";

import { BookCallButton } from "./book-call-button";
import { DeploymentBoundary } from "./deployment-boundary";

const stats = [
	{ value: "AGPLv3", label: "Open source, every line reviewable" },
	{ value: "3", label: "Deployment models, one codebase" },
	{ value: "Unlimited", label: "Retention when self-hosted, custom on cloud" },
	{ value: "24/7", label: "Premium support" },
];

export function EnterpriseHero() {
	return (
		<section className="relative overflow-hidden pt-28 md:pt-36">
			<div
				aria-hidden
				className="absolute inset-0 -z-10 size-full bg-[linear-gradient(to_right,var(--border)_1px,transparent_1px),linear-gradient(to_bottom,var(--border)_1px,transparent_1px)] bg-[size:64px_64px] opacity-40 [mask-image:radial-gradient(ellipse_at_top,black_10%,transparent_70%)]"
			/>
			<div className="mx-auto max-w-7xl px-6">
				<div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-[1.1fr_1fr] lg:gap-16">
					<div className="space-y-8 text-center lg:text-left">
						<Tag icon={<Building2 />} variant="default">
							Ploy for enterprise
						</Tag>
						<div>
							<h1 className="mx-auto max-w-3xl text-balance text-5xl font-bold leading-[1.05] tracking-tight sm:text-6xl lg:mx-0">
								Production agents.{" "}
								<span className="text-muted-foreground">
									Inside your boundary.
								</span>
							</h1>
							<p className="mx-auto mt-8 max-w-xl text-lg leading-relaxed text-muted-foreground lg:mx-0">
								Run apps and AI agents on managed, dedicated, or fully
								self-hosted Ploy. The same open-source platform in every model,
								with security review, SLAs, and 24/7 support from the team that
								builds it.
							</p>
						</div>
						<div className="flex flex-wrap items-center justify-center gap-4 lg:justify-start">
							<BookCallButton
								size="lg"
								location="enterprise"
								arrow
								className="w-full sm:w-auto"
							/>
							<Button
								size="lg"
								variant="outline"
								className="w-full sm:w-auto"
								render={<Link href="#deployment" />}
							>
								Compare deployment models
							</Button>
						</div>
						<p className="text-sm text-muted-foreground">
							Prefer email?{" "}
							<a
								href="mailto:contact@meetploy.com"
								className="font-medium text-foreground underline-offset-4 hover:underline"
							>
								contact@meetploy.com
							</a>
						</p>
					</div>

					<DeploymentBoundary />
				</div>

				<ul className="mt-20 grid grid-cols-2 border-l border-t border-border lg:grid-cols-4">
					{stats.map((stat) => (
						<li
							key={stat.label}
							className="border-b border-r border-border bg-background p-6"
						>
							<p className="text-3xl font-bold tracking-tight">{stat.value}</p>
							<p className="mt-2 text-sm text-muted-foreground">{stat.label}</p>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}
