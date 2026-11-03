import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { executionRegistrationPublicTrust } from "@meetploy/sandbox-core";
import {
	rootTransportProvisionEnvelopeHash,
	signPlatformRootTransportProvisionGrant,
} from "@meetploy/sandbox-core/root-provision";
import {
	rootRecipientEvidenceHash,
	rootRecipientObservationHash,
	sealRootTransportTicket,
	signPlatformRootRecipientEvidence,
} from "@meetploy/sandbox-core/root-transport";

import { fixture } from "./testing/execution-controller.fixture.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type { ExecutionControllerBundle } from "./execution-controller-bundle.js";
import type { OwnedRecipientReceiptPins } from "./execution-recipient-runtime.js";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
	ControllerReadyEvidence,
} from "@meetploy/sandbox-core";
import type { RootRecipientObservation } from "@meetploy/sandbox-core/root-transport";

const historicalStoragePin = Object.freeze({
	sha256: "b87a8c944ed50069c14d1f30076d9fb61a928476ef361e6f04f939d86d9ad605",
	bytes: 909432,
});
const historicalGuestPin = Object.freeze({
	sha256: "439c97ce6c9068ac9bf5b2056ef13701d889d6e7bf8656fb799fcb0f1302522e",
	bytes: 917937,
});

const enabled = process.env.RUN_EXECUTION_GUEST_KERNEL_TESTS === "1";
/** Root1822 explicit LOCAL TEST-ONLY merged descriptor; original b87/439c/DFF remain rejected historical pins, never production defaults. */
const qualifiedMergedPin = Object.freeze({
	sha256: "73ccfbe0288ae20a9b87998b11863983d758e90e4ab5f3c22d82455a2b0c12a8",
	bytes: 923084,
});
function docker(...args: string[]): string {
	return execFileSync("docker", args, {
		encoding: "utf8",
		timeout: 20000,
		maxBuffer: 65536,
	}).trim();
}
function digest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}
type Port = Pick<BoatRuntime, "name" | "inspectState" | "writeFile" | "exec">;
async function kernelFixture() {
	const loader = (await import(
		new URL("../dist/execution-controller-bundle.js", import.meta.url).href
	)) as {
		loadExecutionControllerBundle: (p: unknown) => ExecutionControllerBundle;
	};
	const serviceModule = (await import(
		new URL("../dist/execution-controller-service.js", import.meta.url).href
	)) as {
		PrivateExecutionControllerService: new (options: unknown) => {
			install: (scope: unknown, id: string) => Promise<ControllerReadyEvidence>;
		};
	};
	const recipientModule = (await import(
		new URL("../dist/execution-recipient-runtime.js", import.meta.url).href
	)) as {
		PrivateBoatRecipientRuntime: new (
			port: Port,
			bundle: ExecutionControllerBundle,
			bootstrap: unknown,
		) => {
			observe: (
				a: ExecutionAllocationRecord,
				b: ExecutionAttemptRecord,
				challenge: string,
			) => Promise<RootRecipientObservation>;
			provision: (
				a: ExecutionAllocationRecord,
				b: ExecutionAttemptRecord,
				payload: unknown,
				expected: OwnedRecipientReceiptPins,
			) => Promise<unknown>;
			readCompleted: (
				a: ExecutionAllocationRecord,
				b: ExecutionAttemptRecord,
				expected: OwnedRecipientReceiptPins,
			) => Promise<unknown>;
		};
	};
	expect(() =>
		loader.loadExecutionControllerBundle(historicalStoragePin),
	).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
	expect(() =>
		loader.loadExecutionControllerBundle(historicalGuestPin),
	).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
	const bundle = loader.loadExecutionControllerBundle(qualifiedMergedPin),
		f = fixture();
	expect(() =>
		loader.loadExecutionControllerBundle({
			sha256:
				"dff3598ac024394e2ce69377c64296265f9386dbf7f641294b60c2919d84330e",
			bytes: 904288,
		}),
	).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
	const id = docker(
		"run",
		"--rm",
		"--pull=never",
		"-d",
		"--network=none",
		"--memory=512m",
		"--pids-limit=64",
		"--label=suneiro.owner=forge-recipient-runtime",
		"node:22-bookworm-slim",
		"node",
		"-e",
		"setInterval(()=>{},1000)",
	);
	const bodies = new Map<string, string>();
	const operations: string[] = [];
	let loseProvisionAck = false;
	const port: Port = {
		name: "boat",
		inspectState: vi.fn(async (handle) => {
			expect(handle).toBe(id);
			return "running" as const;
		}),
		writeFile: vi.fn(async (handle, path, content) => {
			expect(handle).toBe(id);
			bodies.set(path, content);
			const script =
				"const fs=require('node:fs'),p=process.argv[1];if(!p.startsWith('/home/user/.ploy/env/'))throw Error('public staging only');const b=[];let n=0;process.stdin.on('data',x=>{n+=x.length;if(n>1048576)throw Error('bound');b.push(x)});process.stdin.on('end',()=>{fs.mkdirSync('/home/user/.ploy/env',{recursive:true,mode:0o700});fs.writeFileSync(p,Buffer.concat(b),{flag:'wx',mode:0o600})})";
			const result = spawnSync(
				"docker",
				["exec", "-i", id, "node", "-e", script, path],
				{ input: content, encoding: "utf8", timeout: 20000, maxBuffer: 65536 },
			);
			if (result.error || result.status !== 0) {
				throw Error("PUBLIC synthetic file transport failed");
			}
		}),
		exec: vi.fn(async (handle, command, options) => {
			expect(handle).toBe(id);
			const prefix = "/usr/bin/sudo -n ";
			if (!command.startsWith(prefix)) {
				throw Error("fixed prefix required");
			}
			const current = [...bodies.entries()]
				.filter(([path]) => path.endsWith(".recipient.json"))
				.at(-1);
			const operation = current
				? (JSON.parse(current[1]).operation as string)
				: "install";
			operations.push(operation);
			const result = spawnSync(
				"docker",
				["exec", id, "sh", "-c", command.slice(prefix.length)],
				{
					encoding: "utf8",
					timeout: options?.timeoutMs ?? 20000,
					maxBuffer: 65536,
				},
			);
			if (result.error || (loseProvisionAck && operation === "provision")) {
				throw Error("PUBLIC synthetic lost provision ACK");
			}
			return {
				stdout: result.stdout,
				stderr: result.stderr,
				exitCode: result.status ?? 1,
				truncated: false,
			};
		}),
	};
	try {
		f.attempt().providerHandle = id;
		f.attempt().binding.platformControllerSha256 = qualifiedMergedPin.sha256;
		const operatorConfiguration = { operatorOrigin: "https://ploy.invalid" };
		const service = new serviceModule.PrivateExecutionControllerService({
			...f.options,
			runtime: port,
			bundledController: { bundle, operatorConfiguration },
		});
		const ready = await service.install(f.scope, "attempt");
		const bootstrap = {
			trust: executionRegistrationPublicTrust(f.issuer),
			...operatorConfiguration,
		};
		const runtime = new recipientModule.PrivateBoatRecipientRuntime(
			port,
			bundle,
			bootstrap,
		);
		const challenge = Buffer.alloc(32, 0x56).toString("base64url");
		const payload = async () => {
			const observation = await runtime.observe(
					f.allocation,
					f.attempt(),
					challenge,
				),
				now = Date.now(),
				signers = await f.options.loadSigners(),
				key = signers.evidence;
			const context = {
				protocol: "ploy-root-transport:v1" as const,
				purpose: "root-control-read" as const,
				target: observation.target,
				rootProcess: observation.rootProcess,
				registration: {
					controllerRegistrationId: ready.subject.controllerRegistrationId,
					registrationRevision: ready.registrationRevision,
					backendDeploymentId: bootstrap.trust.backendDeploymentId,
				},
				recipientPublicKeySha256: observation.recipient.publicKeySha256,
				provisionId: observation.recipient.provisionId,
				operatorOrigin: bootstrap.operatorOrigin,
			};
			const expiresAt = Math.min(
				now + 10000,
				f.allocation.originalExecutionExpiresAt,
			);
			const evidence = signPlatformRootRecipientEvidence(
				{
					version: 1,
					authorityClass: "platform-root-recipient-evidence",
					purpose: "execution-root-transport",
					audience: `ploy:root-transport:${bootstrap.trust.backendDeploymentId}:v1`,
					platformIssuerId: key.issuerId,
					keyId: key.keyId,
					keyRevision: key.keyRevision,
					registryRevision: key.registryRevision,
					backendDeploymentId: bootstrap.trust.backendDeploymentId,
					observation,
					observationHash: rootRecipientObservationHash(observation),
					controllerRegistrationId:
						context.registration.controllerRegistrationId,
					registrationRevision: context.registration.registrationRevision,
					providerObservationReceiptId: ready.providerObservationReceiptId,
					issuedAt: now,
					expiresAt,
				},
				key.privateKey,
			);
			const ticket = Buffer.alloc(32, 0x67);
			const envelope = sealRootTransportTicket(
				ticket,
				context,
				evidence,
				ready,
				bootstrap.trust,
				now,
			);
			const expected = {
				provisionId: observation.recipient.provisionId,
				envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
				ticketHash: digest(ticket),
			};
			const grant = signPlatformRootTransportProvisionGrant(
				{
					version: 1,
					authorityClass: "platform-root-transport-provision",
					purpose: "execution-root-transport",
					audience: evidence.audience,
					platformIssuerId: key.issuerId,
					keyId: key.keyId,
					keyRevision: key.keyRevision,
					registryRevision: key.registryRevision,
					backendDeploymentId: bootstrap.trust.backendDeploymentId,
					context,
					recipientEvidenceHash: rootRecipientEvidenceHash(evidence),
					envelopeHash: expected.envelopeHash,
					issuedAt: now,
					expiresAt,
				},
				key.privateKey,
			);
			ticket.fill(0);
			return { payload: { envelope, evidence, grant, ready }, expected };
		};
		return {
			...f,
			id,
			bodies,
			operations,
			runtime,
			ready,
			payload,
			dropProvisionAck: () => {
				loseProvisionAck = true;
			},
			close: () => docker("stop", "--time=1", id),
		};
	} catch (error) {
		docker("stop", "--time=1", id);
		throw error;
	}
}
async function actualReceipt(lostAck: boolean) {
	const f = await kernelFixture();
	try {
		const { payload, expected } = await f.payload();
		if (lostAck) {
			f.dropProvisionAck();
			await expect(
				f.runtime.provision(f.allocation, f.attempt(), payload, expected),
			).rejects.toThrow("EXECUTION_RECIPIENT_IO_UNKNOWN");
		} else {
			expect(
				await f.runtime.provision(f.allocation, f.attempt(), payload, expected),
			).toEqual({ state: "committed", ...expected });
		}
		expect(f.operations.filter((op) => op === "provision")).toHaveLength(1);
		expect(
			await f.runtime.readCompleted(f.allocation, f.attempt(), expected),
		).toEqual({
			state: "committed",
			receipt: { state: "committed", ...expected },
		});
		expect(f.operations.filter((op) => op === "provision")).toHaveLength(1);
		for (const body of f.bodies.values()) {
			expect(body).not.toContain(Buffer.alloc(32, 0x67).toString("base64url"));
			for (const secret of f.secrets) {
				expect(body).not.toContain(secret);
			}
		}
		await expect(
			f.runtime.readCompleted(f.allocation, f.attempt(), {
				...expected,
				ticketHash: "e".repeat(64),
			}),
		).rejects.toThrow("EXECUTION_RECIPIENT_IO_UNKNOWN");
	} finally {
		f.close();
	}
}
describe.skipIf(!enabled)(
	"ACTUAL fixed recipient IO and Root receipt; Source/store/provider ports synthetic, NOT ticket factory authority",
	() => {
		it("observes actual Root RAM key, sends only sealed authenticated ticket and compares exact own receipt", () =>
			actualReceipt(false));
		it("lost provision ACK performs no automatic resend and explicit read uses only own original intent pins", () =>
			actualReceipt(true));
	},
);
