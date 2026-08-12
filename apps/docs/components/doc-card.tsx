"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { usePostHog } from "posthog-js/react";

import type { ReactNode } from "react";

export interface DocCardItem {
	title: string;
	description: string;
	href: string;
	icon: ReactNode;
}

/**
 * Shared card used by every docs landing-page grid. Keeping one implementation
 * means the grids can't drift apart visually as cards are added.
 */
export function DocCard({
	item,
	event,
}: {
	item: DocCardItem;
	/** PostHog event name captured on click. */
	event: string;
}) {
	// The PostHog provider is only mounted when a key is configured, so the
	// hook returns undefined in self-hosted and local setups.
	const posthog = usePostHog();

	return (
		<Link
			prefetch={true}
			href={item.href}
			onClick={() => {
				posthog?.capture(event, { title: item.title, href: item.href });
			}}
			className="group relative flex flex-col gap-3 rounded-xl border border-fd-border bg-fd-card p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md hover:border-fd-primary/40"
		>
			<div className="flex items-center justify-between">
				<div className="flex items-center gap-3">
					<div className="rounded-lg bg-fd-primary/10 p-2 text-fd-primary transition-colors duration-200 group-hover:bg-fd-primary/20">
						{item.icon}
					</div>
					<h3 className="text-sm font-semibold tracking-tight text-fd-foreground">
						{item.title}
					</h3>
				</div>
				<ArrowRight className="size-4 -translate-x-1 text-fd-muted-foreground opacity-0 transition-all duration-200 group-hover:translate-x-0 group-hover:opacity-100 group-hover:text-fd-primary" />
			</div>
			<p className="text-[13px] leading-relaxed text-fd-muted-foreground">
				{item.description}
			</p>
		</Link>
	);
}
