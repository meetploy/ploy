import { NOINDEX_PATHS, SITE_URL } from "@/lib/seo";

import type { MetadataRoute } from "next";

/**
 * Crawlers that read pages in order to answer questions and cite sources.
 * They are listed explicitly so a future tightening of the `*` rule cannot
 * silently remove Ploy from AI answers.
 */
const AI_CITATION_AGENTS = [
	"GPTBot",
	"ChatGPT-User",
	"OAI-SearchBot",
	"PerplexityBot",
	"ClaudeBot",
	"Claude-User",
	"anthropic-ai",
	"Perplexity-User",
	"Google-Extended",
	"Applebot-Extended",
	"meta-externalagent",
	"Amazonbot",
	"DuckAssistBot",
	"MistralAI-User",
	"CCBot",
];

export default function robots(): MetadataRoute.Robots {
	const disallow = [...NOINDEX_PATHS.map((path) => `${path}/`), "/api/"];

	return {
		rules: [
			{ userAgent: "*", allow: "/", disallow },
			{ userAgent: AI_CITATION_AGENTS, allow: "/", disallow },
		],
		sitemap: `${SITE_URL}/sitemap.xml`,
		host: SITE_URL,
	};
}
