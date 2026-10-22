import { describe, expect, test } from "vitest";

import { getTemplateFiles, isValidTemplate } from "./templates.js";

describe("templates", () => {
	test("nextjs-auth ships auth config and the Next.js scripts", () => {
		expect(isValidTemplate("nextjs-auth")).toBe(true);
		const files = getTemplateFiles("nextjs-auth");
		const byPath = new Map(files.map((file) => [file.path, file.content]));

		expect(byPath.get("ploy.yaml")).toContain("binding: AUTH_DB");
		expect(byPath.has("app/account/page.tsx")).toBe(true);
		const pkg = JSON.parse(byPath.get("package.json") ?? "{}") as {
			name: string;
			scripts: Record<string, string>;
			dependencies: Record<string, string>;
		};
		expect(pkg.name).toBe("nextjs-auth");
		expect(pkg.scripts.dev).toBe("next dev");
		expect(pkg.dependencies["@meetploy/nextjs"]).toBeDefined();
	});

	test("rejects unknown templates", () => {
		expect(isValidTemplate("rails")).toBe(false);
	});
});
