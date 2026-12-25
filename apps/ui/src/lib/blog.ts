import type { FaqItem } from "@/lib/faq";

export interface BlogAuthor {
	name: string;
	url?: string;
}

/**
 * Byline for posts whose frontmatter names no author. Search and answer
 * engines weigh a named, linkable author over an anonymous organization.
 */
export const BLOG_DEFAULT_AUTHOR: BlogAuthor = {
	name: "Luca Steeb",
	url: "https://github.com/steebchen",
};

/** Reduces inline markdown to the plain text structured data expects. */
function plainText(markdown: string) {
	return markdown
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/`([^`]*)`|[*_]/g, (_, code: string | undefined) => code ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Reads the FAQ a post already contains, a "Frequently Asked Questions" or
 * "FAQ" section with one `###` heading per question, so the page can emit
 * FAQPage structured data without the questions being written twice.
 */
export function extractFaq(markdown: string): FaqItem[] {
	const lines = markdown.split("\n");
	const start = lines.findIndex((line) =>
		/^##\s+(frequently asked questions|faq)\s*$/i.test(line),
	);
	if (start === -1) {
		return [];
	}

	const items: FaqItem[] = [];
	let question: string | null = null;
	let answer: string[] = [];
	let inCode = false;

	const flush = () => {
		const text = plainText(answer.join(" "));
		if (question && text) {
			items.push({ question, answer: text });
		}
		question = null;
		answer = [];
	};

	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("```")) {
			inCode = !inCode;
			continue;
		}
		if (inCode) {
			continue;
		}
		if (/^(##\s|---\s*$)/.test(line)) {
			break;
		}
		const heading = /^###\s+(.*)$/.exec(line);
		if (heading) {
			flush();
			question = plainText(heading[1] ?? "");
			continue;
		}
		if (question) {
			answer.push(line);
		}
	}
	flush();

	return items;
}
