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

describe("generateWorkerWrapperCode email", () => {
	it("injects the email binding pointed at the emulator inbox", () => {
		const code = generateWorkerWrapperCode(
			{ email: { binding: "MAILER" } },
			"http://localhost:4003",
		);
		expect(code).toContain(
			'import { initializeEmail } from "__ploy_email_runtime__";',
		);
		expect(code).toContain(
			'MAILER: initializeEmail({ fetch: (url, init) => fetch(url, init) }, "http://localhost:4003/email/"),',
		);
	});

	it("adds no binding without a binding name", () => {
		const code = generateWorkerWrapperCode(
			{ email: {} },
			"http://localhost:4003",
		);
		expect(code).not.toContain("initializeEmail");
	});
});
