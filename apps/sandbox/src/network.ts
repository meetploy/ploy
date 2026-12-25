import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { logger } from "@meetploy/logger";
import {
	connectNetwork,
	containerState,
	createInternalNetwork,
	getContainerIpOnNetwork,
	resumeEgressProxy,
	runEgressProxy,
} from "@meetploy/sandbox-core";

import type { SandboxScope } from "@meetploy/shared";

// One internal network per project: sandboxes of different projects can't reach
// each other, and the shared egress proxy joins each project's network.
const SANDBOX_NETWORK_PREFIX =
	process.env.SANDBOX_NETWORK ?? "ploy-sandbox-net";
const PROXY_NAME = process.env.SANDBOX_EGRESS_NAME ?? "ploy-sandbox-egress";
const PROXY_IMAGE = process.env.SANDBOX_EGRESS_IMAGE ?? "node:22-bookworm-slim";
const PROXY_PORT = Number(process.env.SANDBOX_EGRESS_PORT ?? 8080);

// The proxy script ships next to this module (copied into dist on build) and is
// bind-mounted into the proxy container. When this service runs in a container
// but drives the *host* Docker daemon (mounted socket), bind-mount sources
// resolve on the host, not in this container — so set SANDBOX_EGRESS_SCRIPT to a
// path on a directory shared with the host (mounted at the same path on both
// sides); we copy the bundled script there at startup so no manual step is
// needed.
const BUNDLED_SCRIPT_PATH = fileURLToPath(
	new URL("./egress-proxy.cjs", import.meta.url),
);
const PROXY_SCRIPT_PATH =
	process.env.SANDBOX_EGRESS_SCRIPT ?? BUNDLED_SCRIPT_PATH;

/** Make the bundled proxy script available at the host-shared script path. */
function ensureProxyScript(): void {
	if (PROXY_SCRIPT_PATH === BUNDLED_SCRIPT_PATH) {
		return;
	}
	mkdirSync(dirname(PROXY_SCRIPT_PATH), { recursive: true });
	copyFileSync(BUNDLED_SCRIPT_PATH, PROXY_SCRIPT_PATH);
}

/**
 * Network isolation is on by default: sandboxes reach the public internet but
 * not local/private addresses. Set SANDBOX_NETWORK_ISOLATION=false to disable
 * (e.g. for tests that don't exercise the network).
 */
export function isolationEnabled(): boolean {
	return (process.env.SANDBOX_NETWORK_ISOLATION ?? "true") !== "false";
}

/** Per-project internal network name (docker-safe). */
function networkName(scope: SandboxScope): string {
	const safe = scope.projectId.replace(/[^a-zA-Z0-9_.-]/g, "-");
	return scope.externalId.startsWith("ploy-build:")
		? `${SANDBOX_NETWORK_PREFIX}-build-${createHash("sha256").update(scope.externalId).digest("hex").slice(0, 32)}`
		: `${SANDBOX_NETWORK_PREFIX}-${safe}`;
}

/**
 * Ensure the singleton egress proxy (on the bridge, for internet) is ready:
 * it accepts connections, also right after a start or a restart by Docker.
 */
export async function ensureEgressProxy(build = false): Promise<void> {
	const proxyName = build ? `${PROXY_NAME}-build` : PROXY_NAME;
	const state = await containerState(proxyName);
	if (state === "missing") {
		ensureProxyScript();
		await runEgressProxy({
			name: proxyName,
			image: PROXY_IMAGE,
			network: "bridge",
			scriptHostPath: PROXY_SCRIPT_PATH,
			port: PROXY_PORT,
			allow: build ? "" : process.env.SANDBOX_EGRESS_ALLOW,
			aiUrl: build ? "" : process.env.SANDBOX_AI_URL,
		});
		logger.info("Started sandbox egress proxy");
	} else {
		await resumeEgressProxy({ name: proxyName, port: PROXY_PORT });
	}
}

export interface SandboxNetwork {
	network: string;
	/** HTTP(S)_PROXY value the sandbox must use for all egress. */
	proxyUrl: string;
}

/**
 * Ensure the per-project internal network and the shared filtering egress proxy
 * exist and are connected. Returns the network name and the proxy URL to inject.
 */
export async function ensureSandboxNetwork(
	scope: SandboxScope,
): Promise<SandboxNetwork> {
	const build = scope.externalId.startsWith("ploy-build:");
	const proxyName = build ? `${PROXY_NAME}-build` : PROXY_NAME;
	await ensureEgressProxy(build);

	const network = networkName(scope);
	await createInternalNetwork(network);
	// Join the proxy to this project's network (idempotent) so sandboxes on it
	// can reach the proxy — their only route out.
	await connectNetwork(network, proxyName);

	const ip = await getContainerIpOnNetwork(proxyName, network);
	if (!ip) {
		throw new Error(`Could not determine egress proxy IP on ${network}`);
	}
	return { network, proxyUrl: `http://${ip}:${String(PROXY_PORT)}` };
}

/** Proxy environment injected into every sandbox container when isolated. */
export function proxyEnv(proxyUrl: string): Record<string, string> {
	return {
		HTTP_PROXY: proxyUrl,
		HTTPS_PROXY: proxyUrl,
		http_proxy: proxyUrl,
		https_proxy: proxyUrl,
		// Nothing bypasses the proxy.
		NO_PROXY: "",
		no_proxy: "",
	};
}
