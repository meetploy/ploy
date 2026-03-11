import { describe, expect, test } from "vitest";

import {
	DEFAULT_RETRIES,
	getWorkflowRetries,
	getWorkflowName,
	resolveAgentSDKBindings,
	validatePloyConfig,
	type PloyConfig,
} from "./ploy-config.js";

describe("DEFAULT_RETRIES", () => {
	test("should be 3", () => {
		expect(DEFAULT_RETRIES).toBe(3);
	});
});

describe("getWorkflowRetries", () => {
	test("returns undefined for simple string binding", () => {
		expect(getWorkflowRetries("order_processing")).toBeUndefined();
	});

	test("returns undefined when retries is not set in object binding", () => {
		expect(getWorkflowRetries({ name: "order_processing" })).toBeUndefined();
	});

	test("returns retries value when set", () => {
		expect(getWorkflowRetries({ name: "order_processing", retries: 5 })).toBe(
			5,
		);
	});

	test("returns 0 when retries is explicitly set to 0", () => {
		expect(getWorkflowRetries({ name: "order_processing", retries: 0 })).toBe(
			0,
		);
	});
});

describe("validatePloyConfig workflow retries", () => {
	function makeConfig(retries: unknown): PloyConfig {
		return {
			kind: "worker",
			workflow: {
				ORDER_FLOW: {
					name: "order_processing",
					retries: retries as number,
				},
			},
		};
	}

	test("accepts valid retries values", () => {
		for (const retries of [0, 1, 3, 10, 100]) {
			const config = makeConfig(retries);
			const result = validatePloyConfig(config);
			const binding = result.workflow!.ORDER_FLOW;
			expect(typeof binding === "object" && binding.retries).toBe(retries);
		}
	});

	test("accepts config without retries (uses default)", () => {
		const config: PloyConfig = {
			kind: "worker",
			workflow: {
				ORDER_FLOW: { name: "order_processing" },
			},
		};
		expect(() => validatePloyConfig(config)).not.toThrow();
	});

	test("accepts simple string workflow binding", () => {
		const config: PloyConfig = {
			kind: "worker",
			workflow: {
				ORDER_FLOW: "order_processing",
			},
		};
		const result = validatePloyConfig(config);
		expect(getWorkflowName(result.workflow!.ORDER_FLOW)).toBe(
			"order_processing",
		);
		expect(getWorkflowRetries(result.workflow!.ORDER_FLOW)).toBeUndefined();
	});

	test("rejects negative retries", () => {
		expect(() => validatePloyConfig(makeConfig(-1))).toThrow(
			"non-negative integer",
		);
	});

	test("rejects non-integer retries", () => {
		expect(() => validatePloyConfig(makeConfig(1.5))).toThrow(
			"non-negative integer",
		);
	});

	test("rejects non-number retries", () => {
		expect(() => validatePloyConfig(makeConfig("3"))).toThrow(
			"non-negative integer",
		);
	});

	test("retries field coexists with timeout and step_timeout", () => {
		const config: PloyConfig = {
			kind: "worker",
			workflow: {
				ORDER_FLOW: {
					name: "order_processing",
					timeout: 600,
					step_timeout: 120,
					retries: 5,
				},
			},
		};
		const result = validatePloyConfig(config);
		const binding = result.workflow!.ORDER_FLOW as {
			name: string;
			timeout: number;
			step_timeout: number;
			retries: number;
		};
		expect(binding.timeout).toBe(600);
		expect(binding.step_timeout).toBe(120);
		expect(binding.retries).toBe(5);
	});
});

describe("resolveAgentSDKBindings", () => {
	test("canonicalizes legacy agent workflow names", () => {
		const resolved = resolveAgentSDKBindings({
			kind: "worker",
			agentSDK: true,
			workflow: {
				PLOY_AGENT_WORKFLOW: "agent_run",
			},
		});

		expect(resolved.workflow?.PLOY_AGENT_WORKFLOW).toBe("ploy_agent_run");
	});

	test("migrates AGENT_WORKFLOW options onto PLOY_AGENT_WORKFLOW", () => {
		const resolved = resolveAgentSDKBindings({
			kind: "worker",
			agentSDK: true,
			workflow: {
				AGENT_WORKFLOW: {
					name: "agent_run",
					timeout: 123,
					step_timeout: 45,
					retries: 6,
				},
			},
		});

		expect(resolved.workflow?.AGENT_WORKFLOW).toBeUndefined();
		expect(resolved.workflow?.PLOY_AGENT_WORKFLOW).toEqual({
			name: "ploy_agent_run",
			timeout: 123,
			step_timeout: 45,
			retries: 6,
		});
	});
});
