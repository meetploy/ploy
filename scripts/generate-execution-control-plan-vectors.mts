import { writeFileSync } from "node:fs";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { executionControlPlanFixture } from "../packages/sandbox-core/src/testing/execution-control-plan.fixture.js";
const actions = [
	"bootstrap-pinned",
	"transfer-chunk",
	"restore",
	"install-current-auth",
	"start-restored",
] as const;
const value = {
	warning:
		"PUBLIC SYNTHETIC ONLY. No enrollment, real receipt, key, archive or effect grant.",
	version: 1,
	vectors: actions.map((action) => {
		const f = executionControlPlanFixture(action);
		return {
			action,
			request: f.request,
			response: f.reply,
			trust: f.trust,
			requestCanonical: executionSignedBytes(f.request).toString("utf8"),
			responseCanonical: executionSignedBytes(f.reply).toString("utf8"),
		};
	}),
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-control-plan.vectors.json",
		import.meta.url,
	),
	`${JSON.stringify(value, null, 2)}\n`,
);
