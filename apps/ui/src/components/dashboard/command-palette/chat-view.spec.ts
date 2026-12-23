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
