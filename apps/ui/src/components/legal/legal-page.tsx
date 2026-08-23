import Link from "next/link";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";

import type { ReactNode } from "react";

const legalLinks = [
	{ href: "/legal", label: "Overview" },
	{ href: "/legal/terms", label: "Terms" },
	{ href: "/legal/privacy", label: "Privacy" },
	{ href: "/legal/sub-processors", label: "Sub-processors" },
];

export function LegalPage({
	title,
	description,
	children,
}: {
	title: string;
	description: string;
	children: ReactNode;
}) {
	return (
		<div className="min-h-screen bg-background text-foreground">
			<HeroRSC navbarOnly />
			<main>
				<header className="border-b border-border">
					<div className="container mx-auto max-w-4xl px-4 py-16 sm:py-20">
						<p className="mb-4 text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
							Legal
						</p>
						<h1 className="text-4xl font-bold tracking-tight sm:text-5xl">
							{title}
						</h1>
						<p className="mt-5 max-w-2xl text-lg leading-8 text-muted-foreground">
							{description}
						</p>
						<nav
							aria-label="Legal pages"
							className="mt-8 flex flex-wrap gap-x-6 gap-y-3"
						>
							{legalLinks.map((link) => (
								<Link
									key={link.href}
									href={link.href}
									className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
								>
									{link.label}
								</Link>
							))}
						</nav>
					</div>
				</header>
				<div className="container mx-auto max-w-4xl px-4 py-12 sm:py-16">
					{children}
				</div>
			</main>
			<Footer />
		</div>
	);
}

export function PlainEnglish({
	title,
	intro,
	items,
}: {
	title: string;
	intro: string;
	items: { title: string; description: ReactNode }[];
}) {
	return (
		<section aria-labelledby="plain-english-title" className="mb-16">
			<h2
				id="plain-english-title"
				className="text-2xl font-bold tracking-tight"
			>
				{title}
			</h2>
			<p className="mt-3 text-sm leading-6 text-muted-foreground">{intro}</p>
			<div className="mt-8 grid gap-4 sm:grid-cols-2">
				{items.map((item) => (
					<div key={item.title} className="rounded-xl border border-border p-5">
						<h3 className="font-semibold">{item.title}</h3>
						<p className="mt-2 text-sm leading-6 text-muted-foreground">
							{item.description}
						</p>
					</div>
				))}
			</div>
		</section>
	);
}

export function LegalDocument({ children }: { children: ReactNode }) {
	return (
		<article className="prose prose-neutral max-w-none dark:prose-invert prose-headings:scroll-mt-24 prose-headings:tracking-tight prose-a:text-foreground prose-a:underline-offset-4 prose-li:marker:text-muted-foreground prose-table:text-sm">
			{children}
		</article>
	);
}

export function LegalCard({
	href,
	title,
	description,
	linkLabel,
}: {
	href: string;
	title: string;
	description: string;
	linkLabel: string;
}) {
	return (
		<Link
			href={href}
			className="group flex h-full flex-col rounded-xl border border-border p-6 transition-colors hover:border-foreground/30 hover:bg-muted/30"
		>
			<h2 className="text-xl font-semibold tracking-tight">{title}</h2>
			<p className="mt-3 flex-1 text-sm leading-6 text-muted-foreground">
				{description}
			</p>
			<span className="mt-6 text-sm font-medium">
				{linkLabel} <span aria-hidden="true">→</span>
			</span>
		</Link>
	);
}
