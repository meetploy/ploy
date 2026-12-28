import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const apps = ["apps/ui", "ee/apps/admin"];
const pages = ["login", "signup", "forgot-password", "reset-password", "sso"];
const files = apps
	.flatMap((app) => pages.map((page) => `${app}/src/app/${page}/page.tsx`))
	.filter((file) => existsSync(fromRoot(file)));

function fromRoot(file: string) {
	return fileURLToPath(new URL(`../../../../${file}`, import.meta.url));
}

// Before the page's script has run, the browser submits a form by itself.
// Without a method it uses GET and puts every field into the address.
describe("account forms", () => {
	it("finds the pages", () => {
		expect(files.length).toBeGreaterThanOrEqual(5);
	});

	it.each(files)("submits with POST: %s", (file) => {
		const forms = readFileSync(fromRoot(file), "utf8").match(
			/<form\b\s*[^\s>]*/g,
		);
		expect(forms).toEqual([expect.stringMatching(/^<form\s+method="post"$/)]);
	});
});
