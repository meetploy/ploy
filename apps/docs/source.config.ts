import {
	defineConfig,
	defineDocs,
	frontmatterSchema,
	metaSchema,
} from "fumadocs-mdx/config";

import { remarkStripPageTitle } from "./lib/remark-strip-page-title";

// You can customise Zod schemas for frontmatter and `meta.json` here
// see https://fumadocs.vercel.app/docs/mdx/collections#define-docs
export const docs = defineDocs({
	docs: {
		schema: frontmatterSchema.extend({
			seoTitle: frontmatterSchema.shape.title.optional(),
		}),
		postprocess: {
			includeProcessedMarkdown: true,
		},
	},
	meta: {
		schema: metaSchema,
	},
	dir: "content",
});

export default defineConfig({
	// Derives "Last updated" from `git log` per file. It swallows failures and
	// returns undefined when git history isn't available (e.g. a shallow Docker
	// build context), which the page then omits rather than faking a date.
	lastModifiedTime: "git",
	mdxOptions: {
		remarkPlugins: [remarkStripPageTitle],
	},
});
