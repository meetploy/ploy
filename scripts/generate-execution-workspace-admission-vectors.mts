import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { deriveRecoveryExecutionAdmission } from "../packages/sandbox-core/src/execution-admission.js";
import { executionSignedBytes } from "../packages/sandbox-core/src/execution-authority.js";
import { deriveWorkspaceRecoveryExecutionAdmission } from "../packages/sandbox-core/src/execution-workspace-admission.js";
const baseline = JSON.parse(
	readFileSync(
		new URL(
			"../packages/sandbox-core/src/execution-admission.vectors.json",
			import.meta.url,
		),
		"utf8",
	),
) as {
	recovery: { input: Parameters<typeof deriveRecoveryExecutionAdmission>[0] };
};
const legacyExpected = deriveRecoveryExecutionAdmission(
	baseline.recovery.input,
);
const workspaceContentHash = createHash("sha256")
	.update("PUBLIC SYNTHETIC EDITED WORKSPACE V3")
	.digest("hex");
const input = {
		...legacyExpected.descriptor,
		schemaVersion: 3,
		workspaceContentHash,
	},
	expected = deriveWorkspaceRecoveryExecutionAdmission(input);
const value = {
	kind: "PUBLIC-SYNTHETIC-V3-DERIVATION-NOT-SOURCE-OR-ROOT-AUTHORITY",
	schemaVersion: 3,
	fixture: {
		createFingerprint: input.initial.original.storedLegacyCreateRequestHash,
		capturedWorkspaceContentHash: workspaceContentHash,
		parentContentHash: expected.parentContentHash,
	},
	input,
	expected,
	legacyExpected,
	canonical: executionSignedBytes(expected).toString("utf8"),
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-workspace-admission.vectors.json",
		import.meta.url,
	),
	`${JSON.stringify(value, null, 2)}\n`,
);
