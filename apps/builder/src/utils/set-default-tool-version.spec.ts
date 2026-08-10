import { describe, expect, it } from "vitest";

import { buildRepairFailureMessage } from "./set-default-tool-version.js";

import type { ParsedPackageManager } from "./set-default-tool-version.js";

const pm: ParsedPackageManager = { name: "pnpm", version: "10.0.0" };

describe("buildRepairFailureMessage", () => {
	it("reports an invalid version when asdf says the version does not exist", () => {
		const message = buildRepairFailureMessage(
			pm,
			"pnpm: No such version: 10.0.0",
		);

		expect(message).toContain("likely invalid or unpublished");
		expect(message).toContain(
			'pnpm version in your package.json "packageManager"',
		);
		expect(message).toContain("No such version");
	});

	it("reports a transient failure for network-style errors instead of blaming the version", () => {
		const message = buildRepairFailureMessage(
			pm,
			"curl: (35) OpenSSL SSL_connect: Connection reset by peer",
		);

		expect(message).toContain("transient download or registry problem");
		expect(message).toContain("retry the deployment");
		expect(message).not.toContain("invalid or unpublished");
		expect(message).toContain("Connection reset by peer");
	});

	it("reports a transient failure when there is no captured output", () => {
		const message = buildRepairFailureMessage(pm, "");

		expect(message).toContain("transient download or registry problem");
		expect(message).not.toContain("Last error");
	});

	it("truncates very long asdf output to keep the message readable", () => {
		const longOutput = `${"x".repeat(2000)}tail-of-error`;
		const message = buildRepairFailureMessage(pm, longOutput);

		expect(message).toContain("tail-of-error");
		expect(message.length).toBeLessThan(1200);
	});
});
