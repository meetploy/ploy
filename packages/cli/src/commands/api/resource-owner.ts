/* eslint-disable no-console */
import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { Command } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import { trustedExecutionIssuerSchema } from "@meetploy/sandbox-core";

interface Pins {
	confirm: string;
	expectedPolicyRevision: string;
	expectedGrantRevision: string;
	json?: boolean;
}
function revision(raw: string, absent = false): number | null {
	if (absent && raw === "absent") {
		return null;
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || !/^\d+$/.test(raw)) {
		throw Error(
			"Revision must be a positive safe integer, or explicit absent for a first grant",
		);
	}
	return value;
}
function pins(projectId: string, value: Pins) {
	if (value.confirm !== projectId) {
		throw Error("--confirm must equal the exact project ID");
	}
	return {
		confirmation: projectId,
		expectedPolicyRevision: revision(value.expectedPolicyRevision)!,
		expectedGrantRevision: revision(value.expectedGrantRevision, true),
	};
}
function exact(value: unknown, keys: string[]): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).some((key) => !keys.includes(key)) ||
		keys.some((key) => !Object.hasOwn(value, key))
	) {
		throw Error("Public selection JSON has missing or unsupported fields");
	}
	return value as Record<string, unknown>;
}
export async function readPublicResourceOwnerSelection(path: string) {
	let text: string;
	if (path === "-") {
		const chunks: Buffer[] = [];
		let bytes = 0;
		for await (const part of process.stdin) {
			const chunk = Buffer.from(part);
			bytes += chunk.length;
			if (bytes > 16384) {
				throw Error("Public selection JSON exceeds 16KiB");
			}
			chunks.push(chunk);
		}
		text = Buffer.concat(chunks).toString("utf8");
	} else {
		text = await readBoundedPublicFile(path, 16384);
	}
	if (Buffer.byteLength(text, "utf8") > 16384) {
		throw Error("Public selection JSON exceeds 16KiB");
	}
	if (text.includes("PRIVATE KEY")) {
		throw Error("Private key material is forbidden in public selection JSON");
	}
	const body = exact(JSON.parse(text), ["backend", "native"]),
		backend = exact(body.backend, [
			"issuerId",
			"trustedBackendOwnerId",
			"backendPrincipalId",
			"backendDeploymentId",
			"canonicalBackendOrigin",
			"signer",
		]),
		signer = exact(backend.signer, [
			"issuerId",
			"keyId",
			"keyRevision",
			"publicKeySha256",
		]),
		native = exact(body.native, ["accountId", "organizationId"]);
	for (const value of [
		...Object.entries(backend)
			.filter(([key]) => key !== "signer")
			.map(([, value]) => value),
		signer.issuerId,
		signer.keyId,
		native.accountId,
		native.organizationId,
	]) {
		if (typeof value !== "string" || !value || value.length > 2048) {
			throw Error("Public identities must be bounded nonempty strings");
		}
	}
	const origin = new URL(String(backend.canonicalBackendOrigin));
	if (
		origin.protocol !== "https:" ||
		origin.origin !== backend.canonicalBackendOrigin ||
		origin.username ||
		origin.password
	) {
		throw Error(
			"Canonical HTTPS backend origin without credentials is required",
		);
	}
	if (
		!Number.isSafeInteger(signer.keyRevision) ||
		Number(signer.keyRevision) < 1 ||
		typeof signer.publicKeySha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(signer.publicKeySha256)
	) {
		throw Error("Invalid public signer fingerprint or revision");
	}
	return {
		backend: {
			issuerId: String(backend.issuerId),
			trustedBackendOwnerId: String(backend.trustedBackendOwnerId),
			backendPrincipalId: String(backend.backendPrincipalId),
			backendDeploymentId: String(backend.backendDeploymentId),
			canonicalBackendOrigin: String(backend.canonicalBackendOrigin),
			signer: {
				issuerId: String(signer.issuerId),
				keyId: String(signer.keyId),
				keyRevision: Number(signer.keyRevision),
				publicKeySha256: signer.publicKeySha256,
			},
		},
		native: {
			accountId: String(native.accountId),
			organizationId: String(native.organizationId),
		},
	};
}
function print(value: unknown, json?: boolean) {
	console.log(JSON.stringify(value, null, json ? 0 : 2));
}
export function createResourceOwnerCommand(): Command {
	const command = new Command("resource-owner").description(
		"Explicit organization-manager ownership grants and read-only certification; not hosted execution availability",
	);
	command
		.command("inspect <projectId>")
		.option(
			"--binding-id <id>",
			"Select an existing platform-approved signer binding",
		)
		.option("--json")
		.action(
			async (
				projectId: string,
				options: { bindingId?: string; json?: boolean },
			) => {
				const client = await getApiClient();
				const result = await client.GET(
					"/projects/{projectId}/sandbox-policy/resource-owner",
					{
						params: {
							path: { projectId },
							query: options.bindingId ? { bindingId: options.bindingId } : {},
						},
					},
				);
				if (result.error || !result.data) {
					throw new ApiClientError(
						"Ownership metadata unavailable",
						result.response.status,
					);
				}
				print(result.data, options.json);
			},
		);
	command
		.command("certify <projectId>")
		.option("--json")
		.action(async (projectId: string, options: { json?: boolean }) => {
			const client = await getApiClient();
			const result = await client.POST(
				"/projects/{projectId}/sandbox-policy/resource-owner/certification",
				{ params: { path: { projectId } }, body: {} },
			);
			if (result.error || !result.data) {
				throw new ApiClientError(
					"Independent ownership certification unavailable",
					result.response.status,
				);
			}
			print(result.data, options.json);
		});
	command
		.command("approve <projectId>")
		.requiredOption(
			"--selection <path>",
			"Public backend/native identity JSON file, or - for stdin; never credentials",
		)
		.requiredOption("--expected-policy-revision <number>")
		.requiredOption("--expected-grant-revision <number|absent>")
		.requiredOption("--confirm <projectId>")
		.option("--json")
		.action(
			async (projectId: string, options: Pins & { selection: string }) => {
				const body = {
					...pins(projectId, options),
					...(await readPublicResourceOwnerSelection(options.selection)),
				};
				const client = await getApiClient();
				const result = await client.POST(
					"/projects/{projectId}/sandbox-policy/resource-owner/approve",
					{ params: { path: { projectId } }, body },
				);
				if (result.error || !result.data) {
					throw new ApiClientError(
						"Ownership grant denied; inspect current revisions before an explicit retry",
						result.response.status,
					);
				}
				print(result.data, options.json);
			},
		);
	command
		.command("revoke <projectId>")
		.requiredOption("--expected-policy-revision <number>")
		.requiredOption("--expected-grant-revision <number>")
		.requiredOption("--confirm <projectId>")
		.option("--json")
		.action(async (projectId: string, options: Pins) => {
			const body = pins(projectId, options);
			if (body.expectedGrantRevision === null) {
				throw Error("Revocation requires an existing grant revision");
			}
			const client = await getApiClient();
			const result = await client.POST(
				"/projects/{projectId}/sandbox-policy/resource-owner/revoke",
				{ params: { path: { projectId } }, body },
			);
			if (result.error || !result.data) {
				throw new ApiClientError(
					"Ownership revocation denied; inspect current revisions",
					result.response.status,
				);
			}
			print(result.data, options.json);
		});
	command
		.command("pin-metadata <projectId>")
		.option("--json")
		.action(async (projectId: string, options: { json?: boolean }) => {
			const client = await getApiClient();
			const result = await client.POST(
				"/projects/{projectId}/sandbox-policy/resource-owner/pin-metadata",
				{ params: { path: { projectId } }, body: {} },
			);
			if (result.error || !result.data) {
				throw new ApiClientError(
					"Actual native/controller publication metadata unavailable",
					result.response.status,
				);
			}
			print(result.data, options.json);
		});
	for (const operation of ["enroll", "pin-registration"] as const) {
		command
			.command(`${operation} <projectId>`)
			.requiredOption(
				"--descriptor <path>",
				"Public issuer metadata JSON; pin-registration also includes the explicitly approved image alias mapping",
			)
			.requiredOption("--expected-policy-revision <number>")
			.requiredOption("--expected-grant-revision <number>")
			.option(
				"--apply",
				"Apply only with exact preview source head/hash and project confirmation; default preview",
			)
			.option("--confirm <projectId>")
			.option("--source-head <sha256>")
			.option("--descriptor-hash <sha256>")
			.option("--json")
			.action(
				async (
					projectId: string,
					options: {
						descriptor: string;
						expectedPolicyRevision: string;
						expectedGrantRevision: string;
						apply?: boolean;
						confirm?: string;
						sourceHead?: string;
						descriptorHash?: string;
						json?: boolean;
					},
				) => {
					const hash = (value: string | undefined) => {
						if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) {
							throw Error("Exact SHA256 preview pin required");
						}
						return value ?? null;
					};
					const expectedSourceHead = hash(options.sourceHead),
						descriptorHash = hash(options.descriptorHash);
					if (
						options.apply &&
						(options.confirm !== projectId ||
							expectedSourceHead === null ||
							descriptorHash === null)
					) {
						throw Error(
							"Apply requires exact project confirmation, source head and descriptor hash from preview",
						);
					}
					const body = {
						...(await readPublicExecutionDescriptor(
							options.descriptor,
							operation,
						)),
						mode: options.apply ? ("apply" as const) : ("preview" as const),
						...(options.confirm ? { confirmation: options.confirm } : {}),
						expectedPolicyRevision: revision(options.expectedPolicyRevision)!,
						expectedGrantRevision: revision(options.expectedGrantRevision)!,
						expectedSourceHead,
						descriptorHash,
					};
					const client = await getApiClient();
					const path =
						operation === "enroll"
							? "/projects/{projectId}/sandbox-policy/resource-owner/enroll"
							: "/projects/{projectId}/sandbox-policy/resource-owner/pin-registration";
					const result = await client.POST(path, {
						params: { path: { projectId } },
						body,
					});
					if (result.error || !result.data) {
						throw new ApiClientError(
							"Verified operator operation denied; inspect a fresh preview instead of replaying an uncertain apply",
							result.response.status,
						);
					}
					print(result.data, options.json);
				},
			);
	}
	return command;
}
export async function readPublicExecutionDescriptor(
	path: string,
	operation: "enroll" | "pin-registration",
) {
	const text = await readBoundedPublicFile(path, 262144);
	if (
		Buffer.byteLength(text, "utf8") > 262144 ||
		text.includes("PRIVATE KEY")
	) {
		throw Error(
			"Only bounded public issuer metadata is accepted, never private material",
		);
	}
	const raw = exact(
		JSON.parse(text),
		operation === "enroll" ? ["issuer"] : ["issuer", "registration"],
	);
	const issuer = trustedExecutionIssuerSchema.parse(raw.issuer);
	if (operation === "enroll") {
		return { issuer };
	}
	const registration = exact(raw.registration, [
		"provider",
		"image",
		"platformControllerSha256",
	]);
	if (
		registration.provider !== "boat" ||
		typeof registration.image !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,511}$/.test(registration.image) ||
		typeof registration.platformControllerSha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(registration.platformControllerSha256)
	) {
		throw Error("Invalid explicit native image-alias mapping");
	}
	return {
		issuer,
		registration: {
			provider: "boat" as const,
			image: registration.image,
			platformControllerSha256: registration.platformControllerSha256,
		},
	};
}
/** Keep one regular-file descriptor and allocate/read at most limit+1 bytes, regardless of path replacement or growth. */
export async function readBoundedPublicFile(
	path: string,
	limit: number,
): Promise<string> {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 262144) {
		throw Error("Invalid public input bound");
	}
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile()) {
			throw Error("Public input must be a regular file");
		}
		if (info.size > limit) {
			throw Error("Public input exceeds byte limit");
		}
		const buffer = Buffer.allocUnsafe(limit + 1);
		let used = 0;
		while (used < buffer.length) {
			const requested = buffer.length - used;
			const { bytesRead } = await file.read(buffer, used, requested, used);
			if (
				!Number.isSafeInteger(bytesRead) ||
				bytesRead < 0 ||
				bytesRead > requested
			) {
				throw Error("Invalid public file read");
			}
			if (bytesRead === 0) {
				break;
			}
			used += bytesRead;
		}
		if (used > limit) {
			throw Error("Public input exceeds byte limit");
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(
			buffer.subarray(0, used),
		);
	} finally {
		await file.close();
	}
}
