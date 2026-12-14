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
			'import { initializeEmail, createInboundEmail } from "__ploy_email_runtime__";',
		);
		expect(code).toContain(
			'MAILER: initializeEmail({ fetch: (url, init) => fetch(url, init) }, "http://localhost:4003/email/"),',
		);
	});

	it("delivers received email to email() without a send binding", () => {
		const code = generateWorkerWrapperCode(
			{ email: { receive: ["support@acme.ploy.email"] } },
			"http://localhost:4003",
		);
		expect(code).not.toContain("initializeEmail(");
		expect(code).toContain(
			'request.headers.get("X-Ploy-Email-Trigger") === "true"',
		);
		expect(code).toContain("await userWorker.email(inbound.message");
	});

	it("leaves projects without email unchanged", () => {
		const code = generateWorkerWrapperCode({}, "http://localhost:4003");
		expect(code).not.toContain("__ploy_email_runtime__");
		expect(code).not.toContain("X-Ploy-Email-Trigger");
	});
});

describe("generateWorkerWrapperCode queue", () => {
	it("answers a handler's retry or dead-letter result to the emulator", () => {
		const code = generateWorkerWrapperCode(
			{ queue: { TASKS: "tasks" } },
			"http://localhost:4003",
		);
		expect(code).toContain(
			"const __ployQueueMessageFailureBody = function queueMessageFailureBody(",
		);
		expect(code).toContain("__ployQueueMessageFailureBody(result, false)");
		expect(code).toContain("__ployQueueMessageFailureBody(error, true)");
	});
});
