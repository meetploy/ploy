import { describe, expect, it } from "vitest";

import { generateWorkerWrapperCode } from "./worker-wrapper.js";

describe("generateWorkerWrapperCode auth", () => {
	it("injects PLOY_AUTH and proxies /_ploy/auth to the emulator", () => {
		const code = generateWorkerWrapperCode(
			{ auth: { binding: "AUTH_DB" } },
			"http://localhost:4003",
		);
		expect(code).toContain(
			'PLOY_AUTH: createDevAuth("http://localhost:4003/auth")',
		);
		expect(code).toContain('ployAuthUrl.pathname.startsWith("/_ploy/auth/")');
		expect(code).toContain('headers.set("X-Forwarded-Host", ployAuthUrl.host)');
	});

	it("leaves projects without auth unchanged", () => {
		const code = generateWorkerWrapperCode({}, "http://localhost:4003");
		expect(code).not.toContain("PLOY_AUTH");
		expect(code).not.toContain("/_ploy/auth");
	});
});
