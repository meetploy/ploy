import { ChangelogComponent } from "@/components/changelog";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { canonical } from "@/lib/seo";

import type { Changelog } from "content-collections";

export default async function ChangelogPage() {
	const { allChangelogs } = await import("content-collections");

	const sortedEntries = allChangelogs
		.sort(
			(a: Changelog, b: Changelog) =>
				new Date(b.date).getTime() - new Date(a.date).getTime(),
		)
		.filter((entry: Changelog) => !entry?.draft)
		.map(({ ...entry }: Changelog) => entry);

	return (
		<div>
			<HeroRSC navbarOnly />
			<ChangelogComponent entries={sortedEntries} />
		</div>
	);
}

export async function generateMetadata() {
	return {
		title: "Changelog | Ploy",
		description:
			"Every new feature, improvement, and fix shipped to the Ploy agent deployment platform.",
		alternates: { canonical: canonical("/changelog") },
		openGraph: {
			title: "Changelog - Ploy",
			description:
				"Stay up to date with the latest features, improvements, and fixes in Ploy.",
			type: "website",
		},
		twitter: {
			card: "summary_large_image",
			title: "Changelog - Ploy",
			description:
				"Stay up to date with the latest features, improvements, and fixes in Ploy.",
		},
	};
}
