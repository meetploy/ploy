import { ArrowLeftIcon } from "lucide-react";
import Markdown from "markdown-to-jsx";
import Link from "next/link";
import { notFound } from "next/navigation";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { LegalSummary } from "@/components/legal/legal-summary";
import { canonical } from "@/lib/seo";
import { getMarkdownOptions } from "@/lib/utils/markdown";

import type { Legal } from "content-collections";
import type { Metadata } from "next";
import type { ComponentProps } from "react";

interface LegalEntryPageProps {
	params: Promise<{ slug: string }>;
}

function ScrollableTable(props: ComponentProps<"table">) {
	return (
		<div
			role="region"
			aria-label="Scrollable table"
			tabIndex={0}
			className="overflow-x-auto"
		>
			<table {...props} className="min-w-4xl" />
		</div>
	);
}

export default async function LegalEntryPage({ params }: LegalEntryPageProps) {
	const { allLegals } = await import("content-collections");
	const { slug } = await params;
	const entry = allLegals.find((entry: Legal) => entry.slug === slug);

	if (!entry) {
		notFound();
	}

	const { overrides } = getMarkdownOptions();

	return (
		<>
			<HeroRSC navbarOnly />
			<div className="min-h-screen bg-background pt-30 text-foreground">
				<main className="container mx-auto px-4 py-8">
					<div className="mx-auto max-w-4xl">
						<div className="mb-8">
							<Link
								href="/legal"
								className="inline-flex items-center text-sm text-muted-foreground transition-colors hover:text-foreground"
							>
								<ArrowLeftIcon className="mr-2 h-4 w-4" />
								Back to legal information
							</Link>
						</div>

						<LegalSummary slug={slug} />

						<article className="prose prose-lg max-w-none dark:prose-invert prose-headings:scroll-mt-24 prose-headings:tracking-tight prose-a:text-foreground prose-a:underline-offset-4 prose-li:marker:text-muted-foreground prose-table:text-sm">
							<Markdown
								options={{
									overrides: { ...overrides, table: ScrollableTable },
								}}
							>
								{entry.content}
							</Markdown>
						</article>
					</div>
				</main>
				<Footer />
			</div>
		</>
	);
}

export async function generateStaticParams() {
	const { allLegals } = await import("content-collections");

	return allLegals.map((entry: Legal) => ({ slug: entry.slug }));
}

export async function generateMetadata({
	params,
}: LegalEntryPageProps): Promise<Metadata> {
	const { allLegals } = await import("content-collections");
	const { slug } = await params;
	const entry = allLegals.find((entry: Legal) => entry.slug === slug);

	if (!entry) {
		return {};
	}

	return {
		title: `${entry.title} | Ploy`,
		description: entry.description,
		alternates: { canonical: canonical(`/legal/${entry.slug}`) },
		openGraph: {
			title: `${entry.title} | Ploy`,
			description: entry.description,
			type: "website",
		},
	};
}
