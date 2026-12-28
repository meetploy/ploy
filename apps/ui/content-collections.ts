import { defineCollection, defineConfig } from "@content-collections/core";
import { z } from "zod";

const changelog = defineCollection({
	name: "changelog",
	directory: "src/content/changelog",
	include: "**/*.md",
	schema: z.object({
		id: z.string(),
		slug: z.string(),
		date: z.string(),
		title: z.string(),
		summary: z.string(),
		draft: z.boolean().optional(),
		image: z.object({
			src: z.string(),
			alt: z.string(),
			width: z.number(),
			height: z.number(),
		}),
	}),
});

const blog = defineCollection({
	name: "blog",
	directory: "src/content/blog",
	include: "**/*.md",
	schema: z.object({
		id: z.string(),
		slug: z.string(),
		date: z.string(),
		title: z.string(),
		summary: z.string(),
		/** ISO date of the last substantive edit; shown and emitted as dateModified. */
		updated: z.string().optional(),
		/** Person who wrote the post. Omit to use the default byline in src/lib/blog.ts. */
		author: z
			.object({ name: z.string(), url: z.string().optional() })
			.optional(),
		draft: z.boolean().optional(),
		categories: z.array(z.string()).default([]),
		image: z
			.object({
				src: z.string(),
				alt: z.string(),
				width: z.number(),
				height: z.number(),
			})
			.optional(),
	}),
});

const legal = defineCollection({
	name: "legal",
	directory: "src/content/legal",
	include: "**/*.md",
	schema: z.object({
		id: z.string(),
		slug: z.string(),
		date: z.string(),
		title: z.string(),
		description: z.string(),
	}),
});

const link = z.object({ label: z.string(), href: z.string() });

const guides = defineCollection({
	name: "guides",
	directory: "src/content/guides",
	include: "**/*.md",
	schema: z.object({
		section: z.enum(["deploy", "use-cases", "learn"]),
		slug: z.string(),
		/** Position on the section's hub page. */
		order: z.number(),
		/** The h1. */
		title: z.string(),
		/** Short name used in link lists and breadcrumbs. */
		label: z.string(),
		metaTitle: z.string(),
		description: z.string(),
		/** First paragraph: answers the page's question on its own. */
		answer: z.string(),
		updated: z.string(),
		/** Project name for the shared deploy section, see src/lib/guides.ts. */
		project: z.string().optional(),
		related: z.array(link),
		docs: z.array(link),
	}),
});

export default defineConfig({
	collections: [changelog, blog, legal, guides],
});
