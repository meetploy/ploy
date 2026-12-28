import { FEATURES_REVIEWED } from "@/app/features/[slug]/_data/feature-seo";
import { featureData } from "@/app/features/[slug]/_data/features";
import { alternatives, ALTERNATIVES_REVIEWED } from "@/lib/alternatives";
import { comparisons, COMPARISONS_REVIEWED } from "@/lib/comparisons";
import { getGuides, GUIDE_SECTION_KEYS, guidePath } from "@/lib/guides";
import { PRICING_REVIEWED } from "@/lib/pricing";
import { canonical } from "@/lib/seo";

import type { MetadataRoute } from "next";

function latest(dates: string[]) {
	return dates.length > 0
		? new Date(dates.reduce((a, b) => (a > b ? a : b)))
		: undefined;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
	const { allBlogs, allChangelogs, allLegals } = await import(
		"content-collections"
	);

	const publishedPosts = allBlogs.filter((entry) => !entry.draft);
	const publishedChangelogs = allChangelogs.filter((entry) => !entry.draft);
	const legalModified = (slug: string) => {
		const entry = allLegals.find((legal) => legal.slug === slug);
		return entry ? new Date(entry.date) : undefined;
	};
	const featuresModified = new Date(FEATURES_REVIEWED);
	const compareModified = new Date(COMPARISONS_REVIEWED);
	const alternativesModified = new Date(ALTERNATIVES_REVIEWED);
	const blogModified = latest(
		publishedPosts.map((entry) => entry.updated ?? entry.date),
	);
	const changelogModified = latest(
		publishedChangelogs.map((entry) => entry.date),
	);

	const staticRoutes: MetadataRoute.Sitemap = [
		{
			url: canonical("/"),
			lastModified: featuresModified,
			changeFrequency: "weekly",
			priority: 1,
		},
		{
			url: canonical("/features"),
			lastModified: featuresModified,
			changeFrequency: "monthly",
			priority: 0.9,
		},
		{
			url: canonical("/pricing"),
			lastModified: new Date(PRICING_REVIEWED),
			changeFrequency: "monthly",
			priority: 0.9,
		},
		{
			url: canonical("/compare"),
			lastModified: compareModified,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: canonical("/enterprise"),
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: canonical("/alternatives"),
			lastModified: alternativesModified,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: canonical("/blog"),
			lastModified: blogModified,
			changeFrequency: "weekly",
			priority: 0.7,
		},
		{
			url: canonical("/changelog"),
			lastModified: changelogModified,
			changeFrequency: "weekly",
			priority: 0.7,
		},
		{
			url: canonical("/about"),
			lastModified: featuresModified,
			changeFrequency: "monthly",
			priority: 0.6,
		},
		{
			url: canonical("/legal/terms"),
			lastModified: legalModified("terms"),
			changeFrequency: "yearly",
			priority: 0.3,
		},
		{
			url: canonical("/legal/privacy"),
			lastModified: legalModified("privacy"),
			changeFrequency: "yearly",
			priority: 0.3,
		},
		{
			url: canonical("/legal/sub-processors"),
			lastModified: legalModified("sub-processors"),
			changeFrequency: "monthly",
			priority: 0.3,
		},
	];

	const compare: MetadataRoute.Sitemap = comparisons.map((comparison) => ({
		url: canonical(`/compare/${comparison.slug}`),
		lastModified: compareModified,
		changeFrequency: "monthly",
		priority: 0.8,
	}));

	const alternativesRoutes: MetadataRoute.Sitemap = alternatives.map(
		(entry) => ({
			url: canonical(`/alternatives/${entry.slug}`),
			lastModified: alternativesModified,
			changeFrequency: "monthly",
			priority: 0.8,
		}),
	);

	const allGuides = await getGuides();
	const guides: MetadataRoute.Sitemap = [
		...GUIDE_SECTION_KEYS.map((section) => ({
			url: canonical(`/${section}`),
			lastModified: latest(
				allGuides
					.filter((guide) => guide.section === section)
					.map((guide) => guide.updated),
			),
			changeFrequency: "monthly" as const,
			priority: 0.8,
		})),
		...allGuides.map((guide) => ({
			url: canonical(guidePath(guide)),
			lastModified: new Date(guide.updated),
			changeFrequency: "monthly" as const,
			priority: 0.8,
		})),
	];

	const features: MetadataRoute.Sitemap = Object.keys(featureData).map(
		(slug) => ({
			url: canonical(`/features/${slug}`),
			lastModified: featuresModified,
			changeFrequency: "monthly",
			priority: 0.8,
		}),
	);

	const posts: MetadataRoute.Sitemap = publishedPosts.map((entry) => ({
		url: canonical(`/blog/${entry.slug}`),
		lastModified: new Date(entry.updated ?? entry.date),
		changeFrequency: "yearly",
		priority: 0.6,
	}));

	const changelogs: MetadataRoute.Sitemap = publishedChangelogs.map(
		(entry) => ({
			url: canonical(`/changelog/${entry.slug}`),
			lastModified: new Date(entry.date),
			changeFrequency: "yearly",
			priority: 0.5,
		}),
	);

	return [
		...staticRoutes,
		...guides,
		...features,
		...compare,
		...alternativesRoutes,
		...posts,
		...changelogs,
	];
}
