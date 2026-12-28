import { describe, expect, it } from "vitest";

import { AUTH_EMAIL_KINDS } from "@meetploy/shared";

import { previewAuthEmail } from "./emails.js";

const template = {
	subject: "Hello from {{app_name}}",
	heading: "{{app_name}}",
	body: "Welcome to {{app_name}}.\n\nBye.",
};

describe.each(AUTH_EMAIL_KINDS)("app name in the %s email", (kind) => {
	it("cannot add markup, a line or a link", () => {
		const appName = `<b>"A"</b>\r\n{{link}}`;
		const plain = previewAuthEmail(kind, { appName: "Acme", withLink: true });
		const messages = [
			previewAuthEmail(kind, { appName, withLink: true }),
			previewAuthEmail(kind, { appName, withLink: true, template }),
		];
		for (const message of messages) {
			expect(message.subject).toContain(`<b>"A"</b> {{link}}`);
			expect(message.subject).not.toMatch(/[\r\n]/);
			expect(message.html).toContain(
				"&lt;b&gt;&quot;A&quot;&lt;/b&gt; {{link}}",
			);
			expect(message.html).not.toContain("<b>");
			expect(message.html.match(/href=/g)).toEqual(plain.html.match(/href=/g));
			expect(message.text.match(/https:/g)).toEqual(
				plain.text.match(/https:/g),
			);
		}
		expect(messages[0].text.split("\n")).toHaveLength(
			plain.text.split("\n").length,
		);
	});
});
