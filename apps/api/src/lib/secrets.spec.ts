import { afterEach, describe, expect, it, vi } from "vitest";

import { validateProductionSecrets } from "./secrets.js";

describe("production secrets", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("allows missing secrets outside production", () => {
		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("AUTH_SECRET", "");
		vi.stubEnv("GITHUB_WEBHOOK_SECRET", "");

		expect(() => validateProductionSecrets()).not.toThrow();
	});

	it("accepts configured production secrets", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("AUTH_SECRET", "configured-auth-secret");
		vi.stubEnv("GITHUB_WEBHOOK_SECRET", "configured-webhook-secret");

		expect(() => validateProductionSecrets()).not.toThrow();
	});

	it("rejects missing production secrets", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("AUTH_SECRET", "");
		vi.stubEnv("GITHUB_WEBHOOK_SECRET", "   ");

		expect(() => validateProductionSecrets()).toThrow(
			"AUTH_SECRET, GITHUB_WEBHOOK_SECRET must be set in production",
		);
	});

	it("rejects sample secrets from the installer and docs", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("AUTH_SECRET", "change_me_to_a_secure_random_string");
		vi.stubEnv("GITHUB_WEBHOOK_SECRET", "configured-webhook-secret");

		expect(() => validateProductionSecrets()).toThrow(
			"AUTH_SECRET still use a sample value",
		);
	});
});
