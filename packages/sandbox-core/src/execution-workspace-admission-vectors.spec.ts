import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { deriveRecoveryExecutionAdmission } from "./execution-admission.js";
import { executionSignedBytes } from "./execution-authority.js";
import { deriveWorkspaceRecoveryExecutionAdmission } from "./execution-workspace-admission.js";

function workspaceVectorTests() {
	for (const name of [
		"execution-workspace-admission.vectors.json",
		"execution-workspace-admission.source-vectors.json",
	]) {
		const vector = JSON.parse(
			readFileSync(new URL(name, import.meta.url), "utf8"),
		) as {
			input: ReturnType<
				typeof deriveWorkspaceRecoveryExecutionAdmission
			>["descriptor"];
			expected: ReturnType<typeof deriveWorkspaceRecoveryExecutionAdmission>;
			legacyExpected: ReturnType<typeof deriveRecoveryExecutionAdmission>;
			canonical: string;
		};
		it(`${name}: independently derives identical V3 JCS and captured/legacy/parent separation`, () => {
			const result = deriveWorkspaceRecoveryExecutionAdmission(vector.input);
			expect(result).toEqual(vector.expected);
			expect(executionSignedBytes(result).toString("utf8")).toBe(
				vector.canonical,
			);
			expect(
				new Set([
					result.subject.contentHash,
					result.parentContentHash,
					vector.input.initial.original.storedLegacyCreateRequestHash,
				]).size,
			).toBe(3);
			const { workspaceContentHash: _workspace, ...legacy } = vector.input;
			expect(
				deriveRecoveryExecutionAdmission({ ...legacy, schemaVersion: 2 }),
			).toEqual(vector.legacyExpected);
		});
	}
}
describe(
	"independent Source/Ploy PUBLIC SYNTHETIC V3 workspace derivation vectors",
	workspaceVectorTests,
);
