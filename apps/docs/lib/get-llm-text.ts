import type { source } from "@/lib/source";
import type { InferPageType } from "fumadocs-core/source";

// Always the production docs host, never DOCS_URL: this text is consumed by
// crawlers and pasted into chats, so a localhost link from a dev build would
// be useless wherever it ends up.
const DOCS_URL = "https://docs.meetploy.com";

// Navigation-card components whose target pages are already concatenated in
// full elsewhere in llms-full.txt.
const MDX_COMPONENT_REPLACEMENTS: Record<string, string> = {
	FeatureCards: `Every product has its own section; the index is ${DOCS_URL}/llms.txt.`,
	GettingStartedCards: `Getting started: ${DOCS_URL}/cli (CLI), ${DOCS_URL}/start (Ploy Start SDK), ${DOCS_URL}/nextjs (Next.js), ${DOCS_URL}/vite (Vite), ${DOCS_URL}/self-host (self-hosting).`,
	AIToolingCards: `AI tooling: ${DOCS_URL}/llms.txt (docs index for LLMs), ${DOCS_URL}/llms-full.txt (this file), ${DOCS_URL}/ai-skills (agent skills), and ${DOCS_URL}/agent-sdk (Agent SDK).`,
};

function attr(tag: string, name: string): string | undefined {
	return new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1];
}

// A screenshot carries no text, but its alt text describes what the reader is
// missing, so keep that rather than dropping the component silently.
function describeComponent(name: string, tag: string): string {
	if (name === "ThemedImage") {
		const alt = attr(tag, "alt");
		return alt ? `[Screenshot: ${alt}]` : "";
	}
	return MDX_COMPONENT_REPLACEMENTS[name] ?? "";
}

// Raw MDX component tags and import statements mean nothing to LLM readers;
// swap known navigation components for text pointers and drop the rest instead
// of leaking JSX. Fenced code blocks are left untouched so JSX and YAML code
// samples survive intact.
function replaceMdxComponents(text: string): string {
	return text
		.split(/(```[\s\S]*?```)/)
		.map((segment) =>
			segment.startsWith("```")
				? segment
				: segment
						// Self-closing components, whether written on one line or
						// spread across several. Lazy `[\s\S]*?` stops at the first
						// `/>`, so consecutive components never merge into one match.
						.replace(
							/^[ \t]*<([A-Z][A-Za-z0-9]*)(?:[\s\S]*?)?\/>[ \t]*$/gm,
							(match, name: string) => describeComponent(name, match),
						)
						// Wrapper components (Callout, Accordions, Tabs…) hold real
						// prose, so drop only the tags and keep the children. A
						// `title` attribute is the section's heading, so it survives
						// as bold text rather than being thrown away with the tag.
						.replace(
							/^[ \t]*<([A-Z][A-Za-z0-9]*)(?:\s[^>]*)?>[ \t]*$/gm,
							(match) => {
								const title = attr(match, "title");
								return title ? `**${title}**` : "";
							},
						)
						.replace(/^[ \t]*<\/[A-Z][A-Za-z0-9]*>[ \t]*$/gm, "")
						.replace(/^[ \t]*(?:import|export)\s[^\n]*$/gm, "")
						.replace(/\n{3,}/g, "\n\n"),
		)
		.join("");
}

export async function getLLMText(page: InferPageType<typeof source>) {
	const processed = await page.data.getText("processed");
	// Root-relative markdown links would be resolved against whatever domain
	// serves this text, so make them absolute docs URLs.
	const absolute = processed.replace(/\]\((\/[^)\s]*)\)/g, `](${DOCS_URL}$1)`);

	return [
		`# ${page.data.title}`,
		`URL: ${DOCS_URL}${page.url}`,
		...(page.data.description ? [`> ${page.data.description}`] : []),
		replaceMdxComponents(absolute).trim(),
	].join("\n\n");
}
