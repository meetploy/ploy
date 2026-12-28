import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity, connect } from "node:tls";

import { forEachWithConcurrency } from "./concurrency.js";
import { SERVING_PROTOCOLS, servingIdentityKey } from "./serving-readiness.js";

import type {
	GatewayServingIdentity,
	ServingCell,
	ServingPolicy,
	ServingProtocol,
	ServingRound,
	ServingRoundClaim,
} from "./serving-readiness.js";
import type { ConnectionOptions, TLSSocket } from "node:tls";

export type ServingSocketFactory = (options: ConnectionOptions) => TLSSocket;

const SAFE_CODES = new Set([
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"ECONNREFUSED",
	"ECONNRESET",
	"EADDRNOTAVAIL",
	"ENETUNREACH",
	"ETIMEDOUT",
]);

function failureCode(error: unknown): string {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		SAFE_CODES.has(error.code)
	) {
		return error.code;
	}
	return "TLS_FAILURE";
}

/** Fresh native TLS only: no HTTPS agent, DNS lookup, session ticket, HTTP, or fallback target. */
export async function probeServingCell(
	identity: GatewayServingIdentity,
	address: string,
	protocol: ServingProtocol,
	signal: AbortSignal,
	connectSocket: ServingSocketFactory = connect,
): Promise<ServingCell> {
	if (!isIP(address) || !identity.gatewayAddresses.includes(address)) {
		throw new Error(
			"Serving cells must use an explicitly pinned Gateway address",
		);
	}
	return await new Promise<ServingCell>((resolve) => {
		let socket: TLSSocket | undefined;
		let fingerprint: string | null = null;
		let finished = false;
		const finish = (authorized: boolean, code: string | null) => {
			if (finished) {
				return;
			}
			finished = true;
			signal.removeEventListener("abort", aborted);
			const result: ServingCell = {
				address,
				requestedProtocol: protocol,
				actualProtocol: socket?.getProtocol() ?? null,
				authorized,
				freshConnection: true,
				sessionReused: socket?.isSessionReused() ?? false,
				leafSha256: fingerprint,
				code,
			};
			socket?.destroy();
			resolve(result);
		};
		const aborted = () => finish(false, "ROUND_ABORTED");
		if (signal.aborted) {
			aborted();
			return;
		}
		signal.addEventListener("abort", aborted, { once: true });
		try {
			socket = connectSocket({
				host: address,
				port: 443,
				servername: identity.servername,
				minVersion: protocol,
				maxVersion: protocol,
				rejectUnauthorized: true,
				checkServerIdentity: (_name, certificate) => {
					fingerprint = createHash("sha256")
						.update(certificate.raw)
						.digest("hex");
					return checkServerIdentity(identity.servername, certificate);
				},
			});
			socket.once("error", (error: unknown) =>
				finish(false, failureCode(error)),
			);
			socket.once("secureConnect", () =>
				finish(socket?.authorized === true, null),
			);
		} catch (error) {
			finish(false, failureCode(error));
		}
	});
}

/** One round means every configured Gateway address and both required protocol versions. */
export async function probeServingRound(
	identity: GatewayServingIdentity,
	policy: ServingPolicy,
	connectSocket: ServingSocketFactory = connect,
	claim?: ServingRoundClaim,
): Promise<ServingRound> {
	servingIdentityKey(identity, policy);
	const startedAtMs = Date.now();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), policy.roundBudgetMs);
	const matrix = identity.gatewayAddresses.flatMap((address) =>
		SERVING_PROTOCOLS.map((protocol) => ({ address, protocol })),
	);
	const cells: ServingCell[] = [];
	try {
		await forEachWithConcurrency(matrix, 4, async ({ address, protocol }) => {
			cells.push(
				await probeServingCell(
					identity,
					address,
					protocol,
					controller.signal,
					connectSocket,
				),
			);
		});
	} finally {
		clearTimeout(timeout);
	}
	return { claim, startedAtMs, completedAtMs: Date.now(), cells };
}
