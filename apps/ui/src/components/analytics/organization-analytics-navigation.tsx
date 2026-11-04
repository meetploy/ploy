import Link from "next/link";

import { organizationAnalyticsHref } from "@/lib/analytics-navigation";

export function OrganizationAnalyticsNavigation({
	orgId,
	product = false,
}: {
	orgId: string;
	product?: boolean;
}) {
	const tabs = [
		{
			label: "Traffic",
			active: !product,
			href: organizationAnalyticsHref(orgId),
		},
		{
			label: "Product analytics",
			active: product,
			href: organizationAnalyticsHref(orgId, true),
		},
	];
	return (
		<div className="space-y-4">
			<div>
				<h1 className="text-2xl font-bold">Analytics</h1>
				<p className="text-muted-foreground text-sm">
					Traffic measures requests across every project. Product analytics and
					Web analytics stay scoped to each project.
				</p>
			</div>
			<nav
				aria-label="Analytics"
				className="border-border flex flex-wrap items-end justify-between gap-x-6 gap-y-2 border-b"
			>
				<div className="flex gap-5">
					{tabs.map((tab) => (
						<Link
							key={tab.label}
							href={tab.href}
							aria-current={tab.active ? "page" : undefined}
							className={`whitespace-nowrap border-b-2 px-1 pb-3 text-sm font-medium transition-colors ${tab.active ? "border-primary text-foreground" : "text-muted-foreground hover:text-foreground border-transparent"}`}
						>
							{tab.label}
						</Link>
					))}
				</div>
				<p className="text-muted-foreground pb-3 text-xs">
					Web analytics is available within each project.
				</p>
			</nav>
		</div>
	);
}
