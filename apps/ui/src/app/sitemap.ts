import { featureData } from "@/app/features/[slug]/_data/features";
import { canonical } from "@/lib/seo";

import type { MetadataRoute } from "next";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
	const { allBlogs, allChangelogs } = await import("content-collections");

	const staticRoutes: MetadataRoute.Sitemap = [
		{ url: canonical("/"), changeFrequency: "weekly", priority: 1 },
		{ url: canonical("/blog"), changeFrequency: "weekly", priority: 0.7 },
		{ url: canonical("/changelog"), changeFrequency: "weekly", priority: 0.7 },
		{ url: canonical("/legal"), changeFrequency: "yearly", priority: 0.4 },
		{
			url: canonical("/legal/terms"),
			changeFrequency: "yearly",
			priority: 0.3,
		},
		{
			url: canonical("/legal/privacy"),
			changeFrequency: "yearly",
			priority: 0.3,
		},
		{
			url: canonical("/legal/sub-processors"),
			changeFrequency: "monthly",
			priority: 0.3,
		},
		{
			url: canonical("/compare/vercel"),
			changeFrequency: "monthly",
			priority: 0.8,
		},
	];

	const features: MetadataRoute.Sitemap = Object.keys(featureData).map(
		(slug) => ({
			url: canonical(`/features/${slug}`),
			changeFrequency: "monthly",
			priority: 0.8,
		}),
	);

	const posts: MetadataRoute.Sitemap = allBlogs
		.filter((entry) => !entry.draft)
		.map((entry) => ({
			url: canonical(`/blog/${entry.slug}`),
			lastModified: new Date(entry.date),
			changeFrequency: "yearly",
			priority: 0.6,
		}));

	const changelogs: MetadataRoute.Sitemap = allChangelogs
		.filter((entry) => !entry.draft)
		.map((entry) => ({
			url: canonical(`/changelog/${entry.slug}`),
			lastModified: new Date(entry.date),
			changeFrequency: "yearly",
			priority: 0.5,
		}));

	return [...staticRoutes, ...features, ...posts, ...changelogs];
}
