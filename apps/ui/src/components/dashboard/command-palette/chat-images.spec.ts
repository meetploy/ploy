import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ChatView } from "./chat-view";

import type { ChatMessage, ToolCallResult } from "./use-ai-chat";

const linkProps = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("next/link", () => ({
	default: ({ prefetch, ...props }: Record<string, unknown>) => {
		linkProps.push({ prefetch, ...props });
		return React.createElement("a", props);
	},
}));

beforeEach(() => {
	vi.stubGlobal("React", React);
	linkProps.length = 0;
});

const IMAGE = "https://images.example/a.png";
const PAGE = "https://pages.example/post";

function renderChat(
	messages: ChatMessage[],
	streamingToolCalls: ToolCallResult[] = [],
): string {
	return renderToStaticMarkup(
		React.createElement(ChatView, {
			messages,
			isLoading: streamingToolCalls.length > 0,
			streamingToolCalls,
			canChat: true,
			onSend: vi.fn(),
			onBack: vi.fn(),
			onClear: vi.fn(),
			onNavigate: vi.fn(),
		}),
	);
}

function render(content: string): string {
	return renderChat([{ role: "assistant", content }]);
}

/**
 * Tags of an answer that name another site anywhere except in the `href` of a
 * link, plus every tag the browser reads as CSS or code. Tags that the empty
 * chat renders as well belong to the interface.
 */
function tagsThatLoad(html: string): string[] {
	const tagsIn = (markup: string) => markup.match(/<[a-z][^>]*>/gi) ?? [];
	const own = new Set(tagsIn(render("")));
	return tagsIn(html).filter((tag) => {
		const rest = /^<a\s/i.test(tag) ? tag.replace(/\shref="[^"]*"/i, "") : tag;
		return (
			!own.has(tag) &&
			(/\.example/i.test(rest) || /^<(style|script)\b/i.test(tag))
		);
	});
}

function links(html: string): { href: string; text: string }[] {
	return [...html.matchAll(/<a\s[^>]*?href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(
		([, href, text]) => ({ href, text: text.replace(/<[^>]*>/g, "") }),
	);
}

const forms: Record<string, string> = {
	markdown: `![Chart](${IMAGE})`,
	"markdown with a title": `![Chart](${IMAGE} "Requests")`,
	"no text": `![](${IMAGE})`,
	"no scheme": "![Chart](//images.example/a.png)",
	reference: `![Chart][chart]\n\n[chart]: ${IMAGE}`,
	"inside a link": `[![Chart](${IMAGE})](${PAGE})`,
	"inside bold text in a link": `[**![Chart](${IMAGE})**](${PAGE})`,
	"inside a heading": `# ![Chart](${IMAGE})`,
	"inside a list": `- [x] ![Chart](${IMAGE})`,
	"inside a table": `| a |\n|---|\n| ![Chart](${IMAGE}) |`,
	"inside a callout": `> [!NOTE]\n> See ![Chart](${IMAGE})`,
	"inside a footnote": `Text[^1]\n\n[^1]: ![Chart](${IMAGE})`,
	"img tag": `<img src="${IMAGE}" alt="Chart">`,
	"img tag inside text": `Before <img src="${IMAGE}"/> after`,
	srcset: `<img srcset="${IMAGE} 2x">`,
	picture: `<picture><source srcset="${IMAGE}"><img alt="Chart"></picture>`,
	svg: `<svg><image href="${IMAGE}"/></svg>`,
	"video poster": `<video poster="${IMAGE}"></video>`,
	frame: `<iframe src="${PAGE}"></iframe>`,
	"image input": `<input type="image" src="${IMAGE}">`,
	"style attribute": `<div style="background:url(${IMAGE})">Chart</div>`,
	"style tag": `<style>body{background:url(${IMAGE})}</style>`,
	"style import": `<style>@import "${PAGE}";</style>`,
	stylesheet: `<link rel="stylesheet" href="${PAGE}">`,
	"prefetch hint": `<link rel="prefetch" href="${PAGE}">`,
	"dns hint": `<link rel="dns-prefetch" href="${PAGE}">`,
	"link with a style": `<a href="${PAGE}" style="background:url(${IMAGE})">Chart</a>`,
	"code fence with a style": `\`\`\`js style="background:url(${IMAGE})"\nconst a = 1;\n\`\`\``,
};

describe("images in an answer", () => {
	it.each(Object.entries(forms))("loads nothing for: %s", (_name, content) => {
		expect(tagsThatLoad(render(content))).toEqual([]);
	});

	it.each(Object.entries(forms))(
		"loads nothing while it arrives: %s",
		(_name, content) => {
			for (let end = 1; end <= content.length; end++) {
				expect(tagsThatLoad(render(content.slice(0, end)))).toEqual([]);
			}
		},
	);

	it("loads nothing from tool calls, streaming or finished", () => {
		const toolCalls: ToolCallResult[] = [
			{
				name: "list_projects",
				arguments: { query: forms.markdown },
				result: {
					total: 1,
					projects: [
						{
							id: "p1",
							name: forms["img tag"],
							description: forms.markdown,
							status: "active",
							kind: "dynamic",
							deploymentUrl: PAGE,
							repository: { fullName: forms.markdown },
						},
					],
				},
			},
			{
				name: "list_deployments",
				arguments: {},
				result: {
					total: 1,
					deployments: [
						{
							id: "d1",
							status: "failure",
							commitMessage: forms.markdown,
							branch: forms["img tag"],
							url: PAGE,
							errorMessage: forms["style tag"],
							createdAt: "2026-01-01T00:00:00.000Z",
						},
					],
				},
			},
		];

		expect(tagsThatLoad(renderChat([], toolCalls))).toEqual([]);
		expect(
			tagsThatLoad(
				renderChat([{ role: "assistant", content: "Done", toolCalls }]),
			),
		).toEqual([]);
	});

	it.each(["markdown", "reference", "inside a table"])(
		"shows text and address as a link: %s",
		(form) => {
			expect(links(render(forms[form]))).toEqual([
				{ href: IMAGE, text: `Chart (${IMAGE})` },
			]);
		},
	);

	it("shows only the address when the image has no text", () => {
		expect(links(render(forms["no text"]))).toEqual([
			{ href: IMAGE, text: IMAGE },
		]);
	});

	it.each(["inside a link", "inside bold text in a link"])(
		"keeps the target of a linked image next to its address: %s",
		(form) => {
			expect(links(render(forms[form]))).toEqual([
				{ href: PAGE, text: "Chart" },
				{ href: IMAGE, text: `Chart (${IMAGE})` },
			]);
		},
	);

	it("names a linked image that has no text", () => {
		expect(links(render(`[![](${IMAGE})](${PAGE})`))).toEqual([
			{ href: PAGE, text: "Image" },
			{ href: IMAGE, text: IMAGE },
		]);
	});

	it("styles every link of an answer as a link", () => {
		const html = render(
			`[Docs](/docs) [Post](${PAGE}) ${forms.markdown} ${forms["inside a link"]}`,
		);
		const tags = html.match(/<a\s[^>]*>/g);

		expect(tags).toHaveLength(5);
		for (const tag of tags ?? []) {
			expect(tag).toMatch(/class="[^"]*underline/);
		}
	});

	it("shows only the text when the address is not a web address", () => {
		const html = render("![Chart](javascript:alert)");

		expect(html).toContain("Chart");
		expect(links(html)).toEqual([]);
	});

	it("does not fetch a dashboard link before it is opened", () => {
		render("[Docs](/docs)");

		expect(linkProps).toEqual([
			expect.objectContaining({ href: "/docs", prefetch: false }),
		]);
	});
});
