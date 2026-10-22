import { describe, expect, it } from "vitest";

import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";

describe("trusted deployment delivery headers", () => {
	it("pins new asynchronous work to its exact deployment", () => {
		expect(
			buildTrustedDeploymentHeaders({
				sourceProjectId: "preview-project",
				sourceDeploymentId: "preview-deployment",
			}),
		).toEqual({
			"X-Ploy-Project-Id": "preview-project",
			"X-Ploy-Deployment-Id": "preview-deployment",
		});
	});

	it("keeps the stored-host fallback for legacy records", () => {
		expect(
			buildTrustedDeploymentHeaders({
				sourceProjectId: "legacy-project",
				sourceDeploymentId: null,
			}),
		).toEqual({});
	});
});
