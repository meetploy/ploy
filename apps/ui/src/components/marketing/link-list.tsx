import { ArrowUpRight } from "lucide-react";
import Link from "next/link";

export interface MarketingLink {
	label: string;
	href: string;
	external?: boolean;
}

/** A titled list of internal or external links, for related-content blocks. */
export function LinkList({
	title,
	links,
}: {
	title: string;
	links: MarketingLink[];
}) {
	if (links.length === 0) {
		return null;
	}

	return (
		<div>
			<h2 className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
				{title}
			</h2>
			<ul className="space-y-3">
				{links.map((link) => (
					<li key={link.href}>
						{link.external ? (
							<a
								href={link.href}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex items-center gap-1 text-sm font-medium text-foreground underline-offset-4 hover:underline"
							>
								{link.label}
								<ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" />
							</a>
						) : (
							<Link
								href={link.href}
								className="text-sm font-medium text-foreground underline-offset-4 hover:underline"
							>
								{link.label}
							</Link>
						)}
					</li>
				))}
			</ul>
		</div>
	);
}
