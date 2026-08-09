import { BlogList } from "@/components/blog/list";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { canonical } from "@/lib/seo";

interface BlogItem {
	id: string;
	slug: string;
	date: string;
	title: string;
	summary: string;
}

export default async function BlogPage() {
	const { allBlogs } = await import("content-collections");

	const sortedEntries = allBlogs
		.sort(
			(a: any, b: any) =>
				new Date(b.date).getTime() - new Date(a.date).getTime(),
		)
		.filter((entry: any) => !entry?.draft)
		.map(({ ...entry }: any) => entry as BlogItem);

	return (
		<div>
			<HeroRSC navbarOnly />
			<BlogList
				entries={sortedEntries}
				heading="Blog"
				subheading="Latest news and updates from Ploy"
			/>
		</div>
	);
}

export async function generateMetadata() {
	return {
		title: "Blog — agent infrastructure notes | Ploy",
		description:
			"Product updates, tutorials, and engineering write-ups on deploying and running AI agents in production.",
		alternates: { canonical: canonical("/blog") },
		openGraph: {
			title: "Blog - Ploy",
			description: "News, tutorials, and deep-dives from the Ploy team.",
			type: "website",
		},
		twitter: {
			card: "summary_large_image",
			title: "Blog - Ploy",
			description: "News, tutorials, and deep-dives from the Ploy team.",
		},
	};
}
