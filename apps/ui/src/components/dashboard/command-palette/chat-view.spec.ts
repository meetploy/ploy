import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it, vi } from "vitest";

import { ChatView } from "./chat-view";

beforeAll(() => {
	vi.stubGlobal("React", React);
});

function render(content: string): string {
	return renderToStaticMarkup(
		React.createElement(ChatView, {
			messages: [{ role: "assistant", content }],
			isLoading: false,
			streamingToolCalls: [],
			canChat: true,
			onSend: vi.fn(),
			onBack: vi.fn(),
			onClear: vi.fn(),
			onNavigate: vi.fn(),
		}),
	);
}

it("formats markdown in an answer", () => {
	const html = render("**done**\n\n- [Projects](/dashboard)");

	expect(html).toMatch(/<strong[^>]*>done<\/strong>/);
	expect(html).toMatch(/<a [^>]*href="\/dashboard"/);
});

it.each(["b", "div", "section"])("shows a <%s> tag as text", (tag) => {
	for (const content of [
		`<${tag}>main</${tag}>`,
		`- branch <${tag}>main</${tag}> deployed`,
	]) {
		const html = render(content);

		expect(html).toContain(`&lt;${tag}&gt;main&lt;/${tag}&gt;`);
	}
});

it("shows a callout with its label", () => {
	const html = render("> [!NOTE]\n> Deployed **main**");

	expect(html).toMatch(
		/<blockquote><p[^>]*>NOTE<\/p><p[^>]*>Deployed <strong[^>]*>main<\/strong><\/p><\/blockquote>/,
	);
});

it.each(['style="top:0"', 'id="main"', 'dangerouslySetInnerHTML="main"'])(
	"keeps only the language of a code fence with %s",
	(attribute) => {
		const html = render(`\`\`\`js ${attribute}\nconst a = 1;\n\`\`\``);

		expect(html).toMatch(
			/<pre class="[^"]*"><code class="lang-js [^"]*">const a = 1;\s*<\/code><\/pre>/,
		);
	},
);
