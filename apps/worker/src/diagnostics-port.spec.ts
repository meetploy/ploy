import { describe, expect, it } from "vitest";

import { diagnosticsListenPort } from "./diagnostics.js";

describe("diagnosticsListenPort", () => {
	it("defaults to 9191 and accepts explicit ports", () => {
		expect(diagnosticsListenPort(undefined)).toBe(9191);
		expect(diagnosticsListenPort("19191")).toBe(19191);
	});

	it("rejects Kubernetes service-link values instead of listening on NaN", () => {
		expect(() => diagnosticsListenPort("tcp://10.128.0.1:9191")).toThrow(
			"Invalid PLOY_DIAGNOSTICS_LISTEN_PORT",
		);
	});
});
