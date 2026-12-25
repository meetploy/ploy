import { GithubIcon, TwitterIcon } from "lucide-react";
import Link from "next/link";

import { featureList } from "@/app/features/[slug]/_data/features";
import { alternatives } from "@/lib/alternatives";
import { comparisons } from "@/lib/comparisons";
import { getConfig } from "@/lib/config-server";
import { getGuides, guidePath } from "@/lib/guides";
import Discord from "@/lib/icons/Discord";
import Logo from "@/lib/icons/Logo";
import { SITE_ENTITY } from "@/lib/seo";

import type { GuideSection } from "@/lib/guides";

interface FooterLink {
	label: string;
	href: string;
	external?: boolean;
}

/** Blog tutorials worth a sitewide link; the rest are reachable from /blog. */
const tutorialLinks: FooterLink[] = [
	{
		label: "Deploy Next.js, step by step",
		href: "/blog/deploy-nextjs-on-ploy",
	},
	{
		label: "Deploy React and Vite",
		href: "/blog/deploy-react-vite-app-on-ploy",
	},
	{
		label: "Deploy TanStack Start",
		href: "/blog/deploy-tanstack-start-on-ploy",
	},
	{
		label: "App with a database",
		href: "/blog/launch-app-with-database-included",
	},
	{
		label: "Background jobs",
		href: "/blog/background-jobs-queues-workflows",
	},
	{ label: "Build a Telegram bot", href: "/blog/telegram-bot-on-ploy" },
	{
		label: "Self-host Ploy",
		href: "/blog/self-host-ploy-vercel-alternative",
	},
	{ label: "Vercel pricing explained", href: "/blog/vercel-pricing-explained" },
	{
		label: "Railway pricing explained",
		href: "/blog/railway-pricing-explained",
	},
	{
		label: "Netlify pricing explained",
		href: "/blog/netlify-pricing-explained",
	},
];

/**
 * Sitewide footer. It links every feature, comparison, and alternatives page so
 * no marketing page is more than two clicks from the homepage, and it renders
 * on the server so those links are in the HTML without any client JavaScript.
 */
export default async function Footer({
	hideSource = false,
}: {
	/** Leaves out the links to the source repository. */
	hideSource?: boolean;
}) {
	const config = getConfig();
	const guides = await getGuides();
	const guideLinks = (section: GuideSection): FooterLink[] =>
		guides
			.filter((guide) => guide.section === section)
			.map((guide) => ({ label: guide.label, href: guidePath(guide) }));

	const columns: { heading: string; links: FooterLink[] }[] = [
		{
			heading: "Product",
			links: [
				{ label: "All features", href: "/features" },
				{ label: "Pricing", href: "/pricing" },
				{ label: "Enterprise", href: "/enterprise" },
				{ label: "Changelog", href: "/changelog" },
				{ label: "Blog", href: "/blog" },
				{ label: "About", href: "/about" },
				{ label: "Docs", href: config.docsUrl, external: true },
				{
					label: "Self-host guide",
					href: `${config.docsUrl}/self-host`,
					external: true,
				},
				...(hideSource
					? []
					: [{ label: "GitHub", href: config.githubUrl, external: true }]),
			],
		},
		{
			heading: "Features",
			links: featureList.map((feature) => ({
				label: feature.title,
				href: `/features/${feature.slug}`,
			})),
		},
		{
			heading: "Compare",
			links: [
				{ label: "All comparisons", href: "/compare" },
				...comparisons.map((comparison) => ({
					label: `Ploy vs ${comparison.competitor}`,
					href: `/compare/${comparison.slug}`,
				})),
			],
		},
		{
			heading: "Alternatives",
			links: [
				{ label: "All alternatives", href: "/alternatives" },
				...alternatives.map((entry) => ({
					label: `${entry.competitor} alternatives`,
					href: `/alternatives/${entry.slug}`,
				})),
			],
		},
		{
			heading: "Use cases",
			links: [
				{ label: "All use cases", href: "/use-cases" },
				...guideLinks("use-cases"),
				{ label: "All hosting guides", href: "/deploy" },
				...guideLinks("deploy"),
			],
		},
		{
			heading: "Guides",
			links: [
				{ label: "All explanations", href: "/learn" },
				...guideLinks("learn"),
				...tutorialLinks,
			],
		},
		{
			heading: "Company",
			links: [
				{ label: "Contact us", href: "mailto:contact@meetploy.com" },
				{ label: "Twitter", href: config.twitterUrl, external: true },
				{ label: "Discord", href: config.discordUrl, external: true },
				{ label: "Legal", href: "/legal" },
				{ label: "Terms", href: "/legal/terms" },
				{ label: "Privacy", href: "/legal/privacy" },
				{ label: "Sub-processors", href: "/legal/sub-processors" },
			],
		},
	];

	return (
		<footer className="border-t border-border py-12">
			<div className="container mx-auto px-4">
				<div className="grid gap-10 xl:grid-cols-[minmax(0,15rem)_1fr]">
					<div>
						<div className="flex items-center space-x-2">
							<Logo className="h-8 w-8 rounded-none" />
							<span className="text-lg font-bold tracking-tight">Ploy</span>
						</div>
						<p className="mt-2 max-w-xs text-sm text-muted-foreground">
							{SITE_ENTITY}
						</p>
						<p className="mt-2 text-sm text-muted-foreground">
							© {new Date().getFullYear()} Ploy. All rights reserved.
						</p>
						<div className="mt-4 flex items-center space-x-4">
							{!hideSource && (
								<a
									href={config.githubUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="text-muted-foreground transition-colors hover:text-foreground"
									aria-label="GitHub"
								>
									<GithubIcon className="h-5 w-5" />
								</a>
							)}
							<a
								href={config.twitterUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="text-muted-foreground transition-colors hover:text-foreground"
								aria-label="Twitter"
							>
								<TwitterIcon className="h-5 w-5" />
							</a>
							<a
								href={config.discordUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="text-muted-foreground transition-colors hover:text-foreground"
								aria-label="Discord"
							>
								<Discord className="h-5 w-5" />
							</a>
						</div>
					</div>

					<nav
						aria-label="Footer"
						className="grid grid-cols-2 gap-8 sm:grid-cols-3 lg:grid-cols-6"
					>
						{columns.map((column) => (
							<div key={column.heading}>
								<h3 className="mb-3 text-xs font-semibold uppercase tracking-widest">
									{column.heading}
								</h3>
								<ul className="space-y-2">
									{column.links.map((link) => (
										<li key={link.label}>
											{link.external || link.href.startsWith("mailto:") ? (
												<a
													href={link.href}
													target={link.external ? "_blank" : undefined}
													rel={
														link.external ? "noopener noreferrer" : undefined
													}
													className="text-sm text-muted-foreground hover:text-foreground"
												>
													{link.label}
												</a>
											) : (
												<Link
													href={link.href}
													prefetch={false}
													className="text-sm text-muted-foreground hover:text-foreground"
												>
													{link.label}
												</Link>
											)}
										</li>
									))}
								</ul>
							</div>
						))}
					</nav>
				</div>
			</div>
		</footer>
	);
}
