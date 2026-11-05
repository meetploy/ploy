import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:tls";

import { beforeAll, describe, expect, it } from "vitest";

import { probeServingCell, probeServingRound } from "./serving-probe.js";
import {
	isCompleteServingRound,
	SERVING_PROTOCOLS,
} from "./serving-readiness.js";
import { hasOpenssl, selfSignedCertificate } from "./test-certificates.js";
import { testIdentity, testPolicy } from "./test-serving.js";

import type { ServingSocketFactory } from "./serving-probe.js";
import type { TestCertificate } from "./test-certificates.js";

const nativePolicy = {
	...testPolicy,
	roundBudgetMs: 2000,
	maximumGapMs: 3000,
	maximumReceiptAgeMs: 500,
	claimTtlMs: 3000,
	evidenceTtlMs: 10000,
};

async function withServer(
	certificate: TestCertificate,
	run: (factory: ServingSocketFactory) => Promise<void>,
) {
	const server = createServer(
		{
			key: certificate.privateKey,
			cert: certificate.chain,
			minVersion: "TLSv1.2",
		},
		(socket) => socket.end(),
	);
	server.on("tlsClientError", () => {});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Expected a local TLS listener");
	}
	const factory: ServingSocketFactory = (options) =>
		connect({
			...options,
			port: address.port,
			ca: options.ca ?? certificate.chain,
		});
	try {
		await run(factory);
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
}

function registerNativeTests() {
	describe("native fresh serving matrix", () => {
		let expected: TestCertificate;
		let replacement: TestCertificate;
		let fallback: TestCertificate;
		beforeAll(() => {
			expect(
				hasOpenssl(),
				"Native security oracle requires the existing OpenSSL test helper",
			).toBe(true);
			expected = selfSignedCertificate([testIdentity.hostname]);
			replacement = selfSignedCertificate([testIdentity.hostname]);
			fallback = selfSignedCertificate(["*.platform.example.test"]);
		});
		const identity = () => ({
			...testIdentity,
			expectedLeafSha256: new X509Certificate(expected.chain).fingerprint256,
			gatewayAddresses: ["127.0.0.1"],
			requiredFamilies: ["ipv4"] as const,
		});

		it("requires fresh strict TLS1.2 AND TLS1.3 with the expected leaf", async () => {
			await withServer(expected, async (factory) => {
				const result = await probeServingRound(
					identity(),
					nativePolicy,
					factory,
				);
				expect(isCompleteServingRound(identity(), nativePolicy, result)).toBe(
					true,
				);
				expect(result.cells.map((cell) => cell.actualProtocol).sort()).toEqual([
					...SERVING_PROTOCOLS,
				]);
				expect(
					result.cells.every(
						(cell) => cell.freshConnection && !cell.sessionReused,
					),
				).toBe(true);
			});
		});
		it("rejects a trusted same-SAN different leaf", async () => {
			await withServer(replacement, async (factory) => {
				const result = await probeServingRound(
					identity(),
					nativePolicy,
					factory,
				);
				expect(result.cells.every((cell) => cell.authorized)).toBe(true);
				expect(isCompleteServingRound(identity(), nativePolicy, result)).toBe(
					false,
				);
			});
		});
		it("observes pass then wrong-SAN failure on new connections", async () => {
			await withServer(expected, async (factory) => {
				expect(
					isCompleteServingRound(
						identity(),
						nativePolicy,
						await probeServingRound(identity(), nativePolicy, factory),
					),
				).toBe(true);
			});
			await withServer(fallback, async (factory) => {
				const result = await probeServingRound(
					identity(),
					nativePolicy,
					factory,
				);
				expect(isCompleteServingRound(identity(), nativePolicy, result)).toBe(
					false,
				);
				expect(
					result.cells.every(
						(cell) => cell.code === "ERR_TLS_CERT_ALTNAME_INVALID",
					),
				).toBe(true);
			});
		});
		it("does not bypass CA verification", async () => {
			await withServer(expected, async (factory) => {
				const withoutTestCa: ServingSocketFactory = (options) =>
					factory({ ...options, ca: [] });
				const result = await probeServingCell(
					identity(),
					"127.0.0.1",
					"TLSv1.2",
					new AbortController().signal,
					withoutTestCa,
				);
				expect(result.authorized).toBe(false);
				expect(result.code).not.toBeNull();
			});
		});
		it("rejects customer DNS and unconfigured fallback addresses before connecting", async () => {
			const signal = new AbortController().signal;
			await expect(
				probeServingCell(
					identity(),
					"customer.example.test",
					"TLSv1.2",
					signal,
				),
			).rejects.toThrow();
			await expect(
				probeServingCell(identity(), "192.0.2.2", "TLSv1.3", signal),
			).rejects.toThrow();
		});
		it("stops an aborted round without any connection", async () => {
			const controller = new AbortController();
			controller.abort();
			const result = await probeServingCell(
				identity(),
				"127.0.0.1",
				"TLSv1.2",
				controller.signal,
				() => {
					throw new Error("Must not connect");
				},
			);
			expect(result.authorized).toBe(false);
			expect(result.code).toBe("ROUND_ABORTED");
		});
	});
}
registerNativeTests();
