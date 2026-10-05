import type { Metadata } from "next";

export const SITE_URL = process.env.UI_URL
	? process.env.UI_URL.replace(/\/$/, "")
	: "https://meetploy.com";

export const SITE_NAME = "Ploy";

export const SITE_TAGLINE = "Vercel for agents";

export const SITE_DESCRIPTION =
	"The deployment platform for AI agents. Git push to ship agents with durable workflows, isolated sandboxes, queues, and built-in model access.";

export function canonical(path = "/") {
	return new URL(path, SITE_URL).toString();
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
	"/invite",
	"/join",
	"/login",
	"/signup",
	"/forgot-password",
	"/reset-password",
];
