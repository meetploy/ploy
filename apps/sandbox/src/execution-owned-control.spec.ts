import { expect, it } from "vitest";

import { PrivateOwnedExecutionControlService } from "./execution-owned-control.js";

it("Host factory rejects caller stores, receivers, contexts and receipt inlets before IO", () => {
	const signer = async () => null;
	for (const key of [
		"store",
		"receiver",
		"birth",
		"receipt",
		"context",
		"clock",
		"monotonic",
		"authorized",
	]) {
		expect(
			() =>
				new PrivateOwnedExecutionControlService({
					loadRequestSigner: signer,
					[key]: {},
				}),
		).toThrow("EXECUTION_OWNED_CONTROL_UNAVAILABLE");
	}
});
