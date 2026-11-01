import {
	NATIVE_SETUP_DIAGNOSTIC_PHASES,
	NATIVE_SETUP_DIAGNOSTIC_V1,
} from "@meetploy/shared";

import type { GuestReportedSetupDiagnostic } from "@meetploy/shared";

/** Identity metadata is usable only after planBoatSetupRecipe verifies its bytes. */
export interface SetupDiagnosticRecipeIdentity {
	operationId: string;
	sourceDigest: string;
	runtimeBundleDigest: string;
	artifacts: readonly { name: string; sha256: string }[];
}
export interface SetupDiagnosticState {
	operationId?: string;
	phase: string;
	sandboxId?: string;
	artifactsUploaded?: boolean;
}

export function observeGuestSetupDiagnostic(
	recipe: SetupDiagnosticRecipeIdentity,
	state: SetupDiagnosticState,
	sandbox: unknown,
): GuestReportedSetupDiagnostic | null {
	const producer = NATIVE_SETUP_DIAGNOSTIC_V1;
	if (
		!isKnownDiagnosticRecipe(recipe) ||
		state.operationId !== recipe.operationId ||
		state.phase !== "setup" ||
		state.artifactsUploaded !== true ||
		!state.sandboxId ||
		!/^bx_[A-Za-z0-9_-]+$/.test(state.sandboxId)
	) {
		return null;
	}
	if (!sandbox || typeof sandbox !== "object" || Array.isArray(sandbox)) {
		return null;
	}
	const prototype = Object.getPrototypeOf(sandbox);
	if (prototype !== Object.prototype && prototype !== null) {
		return null;
	}
	const id = Object.getOwnPropertyDescriptor(sandbox, "id")?.value as unknown;
	const status = Object.getOwnPropertyDescriptor(sandbox, "setupStatus")
		?.value as unknown;
	if (id !== state.sandboxId || status !== "failed") {
		return null;
	}
	const detail = Object.getOwnPropertyDescriptor(sandbox, "setupError")
		?.value as unknown;
	if (
		typeof detail !== "string" ||
		detail.length > 8192 ||
		Buffer.byteLength(detail, "utf8") > 8192
	) {
		return null;
	}
	if (detail.split(producer.prefix).length !== 2) {
		return null;
	}
	const text = detail.endsWith("\n") ? detail.slice(0, -1) : detail;
	const line = text.split("\n").at(-1);
	if (
		!line ||
		line.length > 255 ||
		!/^[\x20-\x7e]+$/.test(line) ||
		!line.startsWith(producer.prefix)
	) {
		return null;
	}
	try {
		const value: unknown = JSON.parse(line.slice(producer.prefix.length));
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			return null;
		}
		const projected = projectGuestSetupDiagnostic(recipe, {
			...value,
			kind: "guest-reported",
			producer: producer.producer,
		});
		if (!projected) {
			return null;
		}
		const canonical = {
			version: 1,
			phase: projected.phase,
			exitCode: projected.exitCode,
			sourceSha256: projected.sourceSha256,
		};
		if (`${producer.prefix}${JSON.stringify(canonical)}` !== line) {
			return null;
		}
		return projected;
	} catch {
		return null;
	}
}
function isKnownDiagnosticRecipe(
	recipe: SetupDiagnosticRecipeIdentity,
): boolean {
	const producer = NATIVE_SETUP_DIAGNOSTIC_V1;
	if (
		!recipe.operationId ||
		recipe.sourceDigest !== `sha256:${producer.entrySha256}` ||
		recipe.runtimeBundleDigest !== `sha256:${producer.runtimeSha256}` ||
		recipe.artifacts.length !== 4
	) {
		return false;
	}
	const expected = [
		[producer.bodyName, producer.bodySha256],
		[producer.manifestName, producer.manifestSha256],
		[producer.runtimeName, producer.runtimeSha256],
		[producer.versionsName, producer.versionsSha256],
	] as const;
	return expected.every(
		([name, digest]) =>
			recipe.artifacts.filter(
				(artifact) =>
					artifact.name === name && artifact.sha256 === `sha256:${digest}`,
			).length === 1,
	);
}
export function projectGuestSetupDiagnostic(
	recipe: SetupDiagnosticRecipeIdentity,
	value: unknown,
): GuestReportedSetupDiagnostic | null {
	if (
		!isKnownDiagnosticRecipe(recipe) ||
		!value ||
		typeof value !== "object" ||
		Array.isArray(value)
	) {
		return null;
	}
	const fields = value as Record<string, unknown>;
	const producer = NATIVE_SETUP_DIAGNOSTIC_V1;
	const phase = NATIVE_SETUP_DIAGNOSTIC_PHASES.find(
		(candidate) => candidate === fields.phase,
	);
	const exitCode = fields.exitCode;
	if (
		fields.version !== 1 ||
		fields.kind !== "guest-reported" ||
		fields.producer !== producer.producer ||
		!phase ||
		typeof exitCode !== "number" ||
		!Number.isInteger(exitCode) ||
		exitCode < 0 ||
		exitCode > 255 ||
		fields.sourceSha256 !== producer.bodySha256
	) {
		return null;
	}
	return {
		version: 1,
		kind: "guest-reported",
		producer: producer.producer,
		sourceSha256: producer.bodySha256,
		phase,
		exitCode,
	};
}
