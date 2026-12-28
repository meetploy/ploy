import { connect } from "node:tls";

import { requestJobRun } from "@/jobs/wake.js";

import { db, EdgeCertificateState, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { forEachWithConcurrency } from "./concurrency.js";
import { getEdgeTlsConfig, platformHostnames } from "./config.js";

import type { EdgeTlsConfig } from "./config.js";

const BATCH_SIZE = 50;
const CONCURRENCY = 5;
const HANDSHAKE_TIMEOUT_MS = 90_000;
const ISSUING_RETRY_MS = 2 * 60 * 1000;
const FAILED_RETRY_MS = 15 * 60 * 1000;
const SYNCED_RESWEEP_MS = 24 * 60 * 60 * 1000;

interface SweepCandidate {
	state: EdgeCertificateState;
	lastSweptAt: Date | null;
}

/**
 * Whether Caddy should be poked for a hostname now. New hostnames are swept
 * quickly, failures back off, and synced ones daily so Caddy renews them when
 * they enter its renewal window.
 */
export function isSweepDue(row: SweepCandidate, now: Date): boolean {
	if (!row.lastSweptAt) {
		return true;
	}
	const age = now.getTime() - row.lastSweptAt.getTime();
	switch (row.state) {
		case EdgeCertificateState.ISSUING:
			return age >= ISSUING_RETRY_MS;
		case EdgeCertificateState.FAILED:
			return age >= FAILED_RETRY_MS;
		case EdgeCertificateState.SYNCED:
			return age >= SYNCED_RESWEEP_MS;
		case EdgeCertificateState.WAITING_DNS:
			return false;
	}
}

/**
 * Completes a TLS handshake with Caddy for the hostname. Caddy obtains (or
 * renews) an on-demand certificate during the handshake and writes it to the
 * shared storage, where the sync picks it up.
 */
export async function handshake(
	config: Pick<EdgeTlsConfig, "issuerHost" | "issuerPort">,
	hostname: string,
): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const socket = connect({
			host: config.issuerHost,
			port: config.issuerPort,
			servername: hostname,
			ALPNProtocols: ["http/1.1"],
			timeout: HANDSHAKE_TIMEOUT_MS,
		});
		socket.once("secureConnect", () => {
			socket.end();
			resolve();
		});
		socket.once("timeout", () => {
			socket.destroy(new Error("TLS handshake timed out"));
		});
		socket.once("error", reject);
	});
}

export async function runEdgeSweep(
	config: EdgeTlsConfig = getEdgeTlsConfig(),
	now: Date = new Date(),
): Promise<void> {
	const platform = new Set(platformHostnames(config));
	const rows = await db.query.edgeCertificate.findMany({
		where: { dnsPointsToEdge: true, removalRequestedAt: { isNull: true } },
		columns: { id: true, hostname: true, state: true, lastSweptAt: true },
	});

	const due = rows
		.filter((row) => !platform.has(row.hostname) && isSweepDue(row, now))
		.sort(
			(a, b) =>
				(a.lastSweptAt?.getTime() ?? 0) - (b.lastSweptAt?.getTime() ?? 0),
		)
		.slice(0, BATCH_SIZE);

	let failed = 0;

	await forEachWithConcurrency(due, CONCURRENCY, async (row) => {
		try {
			await handshake(config, row.hostname);
			// Caddy stored the certificate before finishing the handshake, so the
			// sync can upload it now instead of on its next interval.
			requestJobRun("edge-tls-sync");
			await db
				.update(tables.edgeCertificate)
				.set({ lastSweptAt: new Date() })
				.where(eq(tables.edgeCertificate.id, row.id));
		} catch (error) {
			failed++;
			const message = error instanceof Error ? error.message : String(error);
			await db
				.update(tables.edgeCertificate)
				.set({
					lastSweptAt: new Date(),
					state:
						row.state === EdgeCertificateState.SYNCED
							? EdgeCertificateState.SYNCED
							: EdgeCertificateState.FAILED,
					lastError: `Certificate issuance failed: ${message}`,
				})
				.where(eq(tables.edgeCertificate.id, row.id));
		}
	});

	if (due.length > 0) {
		logger.info("Edge certificate sweep finished", {
			swept: due.length,
			failed,
		});
	}
}
