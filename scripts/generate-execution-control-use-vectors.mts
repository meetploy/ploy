import { writeFileSync } from "node:fs";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { executionControlUseFixture } from "../packages/sandbox-core/src/testing/execution-control-use.fixture.js";
const actions = [
	"bootstrap-pinned",
	"transfer-chunk",
	"restore",
	"install-current-auth",
	"start-restored",
] as const;
const vectors = await Promise.all(
	actions.map(async (action) => {
		const f = await executionControlUseFixture(action);
		return {
			action,
			request: f.request,
			bundle: f.bundle,
			heldRequest: f.heldRequest,
			trust: f.trust,
			fullPlanReply: f.fullPlanReply,
			metadataCanonical: executionSignedBytes(f.bundle).toString("utf8"),
			sourceCanonical: executionSignedBytes(f.fullPlanReply).toString("utf8"),
		};
	}),
);
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-control-use.vectors.json",
		import.meta.url,
	),
	`${JSON.stringify({ kind: "PUBLIC SYNTHETIC ONLY. heldRequest/fullPlanReply are OFF-WIRE fixture sidecars, not metadata or genuine persisted provenance.", version: 2, vectors }, null, 2)}\n`,
);
