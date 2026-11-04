import { afterEach, describe, expect, it, vi } from "vitest";

import {
	executionOperatorConfiguration,
	executionOperatorReadUrl,
	EXECUTION_ROOT_TRUST_PATH,
	EXECUTION_ROOT_USE_PATH,
} from "./execution-operator-config.js";

function configurationTests() {
	afterEach(() => vi.unstubAllEnvs());
	it("copies and freezes an explicitly injected PUBLIC SYNTHETIC server origin", () => {
		const input = { operatorOrigin: "https://ploy.invalid" };
		const config = executionOperatorConfiguration(input);
		input.operatorOrigin = "https://changed.invalid";
		expect(config).toEqual({ operatorOrigin: "https://ploy.invalid" });
		expect(Object.isFrozen(config)).toBe(true);
		expect(executionOperatorReadUrl(config, "trust")).toBe(
			"https://ploy.invalid" + EXECUTION_ROOT_TRUST_PATH,
		);
		expect(executionOperatorReadUrl(config, "use")).toBe(
			"https://ploy.invalid" + EXECUTION_ROOT_USE_PATH,
		);
	});
	it.each([
		undefined,
		null,
		{},
		[],
		'{"operatorOrigin":"https://ploy.invalid"}',
		{ operatorOrigin: "" },
	])("requires actual strict server composition input, not %j", (raw) => {
		expect(() => executionOperatorConfiguration(raw)).toThrow(
			"EXECUTION_OPERATOR_UNAVAILABLE",
		);
	});
	it.each([
		"http://ploy.invalid",
		"https://ploy.invalid/",
		"https://ploy.invalid/path",
		"https://ploy.invalid?query",
		"https://ploy.invalid#fragment",
		"https://user:secret@ploy.invalid",
		"https://user@ploy.invalid",
		"https://PLOY.INVALID",
		"https://ploy.invalid:443",
		" https://ploy.invalid",
		"https://ploy.invalid\n",
		"//ploy.invalid",
		"file:///etc/passwd",
		"data:text/plain,secret",
		"https://%70loy.invalid",
	])("denies noncanonical or non-HTTPS origin %s", (operatorOrigin) => {
		expect(() => executionOperatorConfiguration({ operatorOrigin })).toThrow(
			"EXECUTION_OPERATOR_UNAVAILABLE",
		);
	});
	it.each([
		"path",
		"callback",
		"namespace",
		"backendOrigin",
		"trust",
		"token",
		"operatorOriginOverride",
	])("never permits caller override field %s", (field) => {
		expect(() =>
			executionOperatorConfiguration({
				operatorOrigin: "https://ploy.invalid",
				[field]: "forbidden",
			}),
		).toThrow("EXECUTION_OPERATOR_UNAVAILABLE");
	});
	it("has no environment, Source or AI fallback when injected configuration is absent", () => {
		vi.stubEnv("PLOY_EXECUTION_OPERATOR_ORIGIN", "https://environment.invalid");
		vi.stubEnv("SANDBOX_AI_URL", "https://ai.invalid");
		vi.stubEnv("BACKEND_ORIGIN", "https://source.invalid");
		expect(() => executionOperatorConfiguration(undefined)).toThrow(
			"EXECUTION_OPERATOR_UNAVAILABLE",
		);
	});
	it("rejects getters, prototypes and arbitrary read paths without coercing inputs", () => {
		let called = false;
		const getter = Object.defineProperty({}, "operatorOrigin", {
			enumerable: true,
			get() {
				called = true;
				return "https://ploy.invalid";
			},
		});
		expect(() => executionOperatorConfiguration(getter)).toThrow(
			"EXECUTION_OPERATOR_UNAVAILABLE",
		);
		expect(called).toBe(false);
		expect(() =>
			executionOperatorConfiguration(
				Object.create({ operatorOrigin: "https://ploy.invalid" }),
			),
		).toThrow("EXECUTION_OPERATOR_UNAVAILABLE");
		expect(() =>
			executionOperatorReadUrl(
				{ operatorOrigin: "https://ploy.invalid" },
				"arbitrary/path" as "trust",
			),
		).toThrow("EXECUTION_OPERATOR_UNAVAILABLE");
	});
	it("never echoes rejected configuration or private data in errors", () => {
		try {
			executionOperatorConfiguration({
				operatorOrigin: "http://secret.invalid",
				token: "PRIVATE_SENTINEL",
			});
			expect.fail("must reject");
		} catch (error) {
			expect(String(error)).toBe("Error: EXECUTION_OPERATOR_UNAVAILABLE");
		}
	});
}
describe(
	"unmounted SERVER-only operator composition contract, not origin authority",
	configurationTests,
);
