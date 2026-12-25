export const docsBaseUrl = (
	process.env.DOCS_URL ?? "https://docs.meetploy.com"
).replace(/\/+$/, "");

/** Address of a page's markdown version: the page URL with `.md` appended. */
export function markdownUrlFor(pageUrl: string, baseUrl = docsBaseUrl): string {
	return `${baseUrl}${pageUrl === "/" ? "/index" : pageUrl}.md`;
}
