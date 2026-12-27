import type { Metadata } from "next";

export const SITE_URL = process.env.UI_URL
	? process.env.UI_URL.replace(/\/$/, "")
	: "https://meetploy.com";

export const SITE_NAME = "Ploy";

export const SITE_TAGLINE = "The agent-first deployment platform";

/** Default document title: brand, category, and the query people search. */
export const SITE_TITLE =
	"Ploy: agent-first deployment platform and Vercel alternative";

/**
 * The one sentence that defines Ploy. It is repeated verbatim on the homepage,
 * /about, /llms.txt, and every comparison and alternatives page so search and
 * answer engines learn the category from a single consistent statement.
 */
export const SITE_ENTITY =
	"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents.";

export const SITE_LEGAL_NAME = "Ploy, Inc.";

export const SITE_DESCRIPTION =
	"Ploy is an open-source, agent-first deployment platform for websites, apps, and AI agents. Crons, email, queues, durable workflows, databases, and sandboxes are built in, on our cloud or your own servers.";

export function canonical(path = "/") {
	return new URL(path, SITE_URL).toString();
}

/** BreadcrumbList structured data; the homepage crumb is added for you. */
export function breadcrumbList(items: { name: string; path: string }[]) {
	return {
		"@context": "https://schema.org",
		"@type": "BreadcrumbList",
		itemListElement: [{ name: SITE_NAME, path: "/" }, ...items].map(
			(item, index) => ({
				"@type": "ListItem",
				position: index + 1,
				name: item.name,
				item: canonical(item.path),
			}),
		),
	};
}

/** FAQPage structured data built from the same items a page renders. */
export function faqPage(items: { question: string; answer: string }[]) {
	return {
		"@context": "https://schema.org",
		"@type": "FAQPage",
		mainEntity: items.map((item) => ({
			"@type": "Question",
			name: item.question,
			acceptedAnswer: { "@type": "Answer", text: item.answer },
		})),
	};
}

/** Formats an ISO date (YYYY-MM-DD) for a visible "last reviewed" line. */
export function formatReviewDate(date: string) {
	return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
		year: "numeric",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});
}

/**
 * Metadata for pages that must stay out of the index — auth flows and
 * token-scoped pages. They carry no search value and would otherwise compete
 * with the homepage on a duplicated title.
 */
export function noindexMetadata(title: string): Metadata {
	return {
		title: `${title} | ${SITE_NAME}`,
		robots: { index: false, follow: false },
	};
}

/** Routes that must never be indexed: authenticated app, auth flows, and one-off token pages. */
export const NOINDEX_PATHS = [
	"/dashboard",
	"/project",
	"/onboarding",
	"/join",
	"/login",
	"/signup",
	"/forgot-password",
	"/reset-password",
];
