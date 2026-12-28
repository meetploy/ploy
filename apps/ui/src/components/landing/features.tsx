"use client";

import { ArrowRight, LayoutGrid } from "lucide-react";
import Link from "next/link";

import { featureData } from "@/app/features/[slug]/_data/features";

import { SectionHeading } from "./section-heading";

import type { FeatureInfo } from "@/app/features/[slug]/_data/features";

/** What the sections above the grid have not already covered. */
const landingSlugs = [
	"database",
	"auth",
	"file-storage",
	"storage",
	"ai",
	"sandboxes",
	"ploy-git",
	"self-hosting",
];

const features: FeatureInfo[] = landingSlugs.flatMap((slug) => {
	const feature = featureData[slug];
	return feature ? [feature] : [];
});

export default function Features() {
	return (
		<section id="features" className="border-t border-border py-16 md:py-24">
			<div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
				<SectionHeading title="The rest of the backend is here too">
					Add what a project needs with a line of ploy.yaml, and it shows up on
					env, both on Ploy and on your laptop with ploy dev.
				</SectionHeading>

				<div className="grid grid-cols-1 border-l border-t border-border md:grid-cols-2 lg:grid-cols-3">
					{features.map((feature) => (
						<FeatureCard key={feature.slug} {...feature} />
					))}
					<Link
						prefetch={true}
						href="/features"
						className="group flex h-full flex-col justify-between border-b border-r border-border bg-muted/30 p-8 transition-colors hover:bg-muted/60"
					>
						<LayoutGrid className="mb-6 size-5 text-muted-foreground" />
						<div>
							<div className="mb-3 flex items-start justify-between gap-2">
								<h3 className="text-xs font-semibold uppercase tracking-widest">
									All features
								</h3>
								<ArrowRight className="mt-0.5 size-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" />
							</div>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Browse every product with code examples and links to the docs.
							</p>
						</div>
					</Link>
				</div>
			</div>
		</section>
	);
}

const FeatureCard = ({
	slug,
	icon: Icon,
	color,
	title,
	summary,
}: FeatureInfo) => {
	return (
		<Link
			prefetch={true}
			href={`/features/${slug}`}
			className="group flex h-full flex-col border-b border-r border-border p-8 transition-colors hover:bg-muted/50"
		>
			<Icon className={`mb-6 size-5 ${color}`} />

			<div className="mb-3 flex items-start justify-between gap-2">
				<h3 className="text-xs font-semibold uppercase tracking-widest">
					{title}
				</h3>
				<ArrowRight className="mt-0.5 size-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" />
			</div>

			<p className="text-sm leading-relaxed text-muted-foreground">{summary}</p>
		</Link>
	);
};
