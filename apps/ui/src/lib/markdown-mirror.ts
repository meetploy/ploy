import { SITE_URL } from "@/lib/seo";

import type { FaqItem } from "@/lib/faq";

/** Helpers for the plain-markdown mirrors of marketing pages that AI agents read. */

function cell(value: string) {
	return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function markdownTable(columns: string[], rows: string[][]) {
	return [
		`| ${columns.map(cell).join(" | ")} |`,
		`| ${columns.map(() => "---").join(" | ")} |`,
		...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
	].join("\n");
}

export function markdownFaq(items: FaqItem[], heading = "FAQ") {
	return [
		`## ${heading}`,
		...items.map((item) => `### ${item.question}\n\n${item.answer}`),
	].join("\n\n");
}

/** Site-relative links made absolute, for readers outside the site. */
export function absoluteLinks(markdown: string) {
	return markdown.replace(/\]\(\//g, `](${SITE_URL}/`);
}

export function markdownResponse(body: string, canonicalUrl: string) {
	return new Response(body, {
		headers: {
			"content-type": "text/markdown; charset=utf-8",
			"cache-control": "public, max-age=3600",
			// The HTML page is the indexable version; this mirror exists for agents.
			"x-robots-tag": "noindex",
			link: `<${canonicalUrl}>; rel="canonical"`,
		},
	});
}
