import { describe, expect, test } from "vitest";

import {
	AI_SDK_INSTRUMENTATION_CODE,
	AI_SDK_PROVIDER_CODE,
	AI_SDK_PROVIDER_IMPORT,
	ployAiGatewayBaseUrl,
} from "./ai-sdk-provider.js";

describe("ployAiGatewayBaseUrl", () => {
	test("mounts the gateway protocol below the OpenAI-compatible root", () => {
		expect(ployAiGatewayBaseUrl("http://ai/v1")).toBe("http://ai/v1/ai");
	});

	test("tolerates trailing slashes", () => {
		expect(ployAiGatewayBaseUrl("https://api.example.com/v1//")).toBe(
			"https://api.example.com/v1/ai",
		);
	});
});

describe("AI_SDK_PROVIDER_CODE", () => {
	test("imports createGateway from the app's own ai package", () => {
		expect(AI_SDK_PROVIDER_CODE).toContain(
			'import { createGateway } from "ai";',
		);
	});

	test("registers the provider without clobbering an existing one", () => {
		expect(AI_SDK_PROVIDER_CODE).toContain(
			"if (!globalThis.AI_SDK_DEFAULT_PROVIDER)",
		);
	});

	test("resolves credentials lazily rather than at module scope", () => {
		const providerAssignment = AI_SDK_PROVIDER_CODE.indexOf(
			"globalThis.AI_SDK_DEFAULT_PROVIDER =",
		);
		const credentialRead = AI_SDK_PROVIDER_CODE.indexOf(
			"process.env.PLOY_AI_TOKEN",
		);

		// The only credential read sits inside a function called on model
		// resolution; a read after the assignment would mean eager capture.
		expect(credentialRead).toBeGreaterThan(-1);
		expect(credentialRead).toBeLessThan(providerAssignment);
		expect(AI_SDK_PROVIDER_CODE).toContain(
			"languageModel: (modelId) => ployGateway().languageModel(modelId)",
		);
	});

	test("derives the gateway URL the same way as ployAiGatewayBaseUrl", () => {
		expect(AI_SDK_PROVIDER_CODE).toContain(
			'ployAiUrl.replace(/\\/+$/, "") + "/ai"',
		);
	});

	test("allows an explicit gateway URL override", () => {
		expect(AI_SDK_PROVIDER_CODE).toContain("process.env.PLOY_AI_GATEWAY_URL");
	});
});

describe("AI_SDK_INSTRUMENTATION_CODE", () => {
	test("imports the provider and exports the register hook Next.js expects", () => {
		expect(AI_SDK_INSTRUMENTATION_CODE).toContain(AI_SDK_PROVIDER_IMPORT);
		expect(AI_SDK_INSTRUMENTATION_CODE).toContain("export function register()");
	});
});
