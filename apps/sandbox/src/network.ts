import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { logger } from "@meetploy/logger";
import {
	connectNetwork,
	containerState,
	createInternalNetwork,
	getContainerIpOnNetwork,
	runEgressProxy,
	startContainer,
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
	return `${SANDBOX_NETWORK_PREFIX}-${safe}`;
}

/** Ensure the singleton egress proxy is running (on the bridge, for internet). */
export async function ensureEgressProxy(): Promise<void> {
	const state = await containerState(PROXY_NAME);
	if (state === "missing") {
		ensureProxyScript();
		await runEgressProxy({
			name: PROXY_NAME,
			image: PROXY_IMAGE,
			network: "bridge",
			scriptHostPath: PROXY_SCRIPT_PATH,
			port: PROXY_PORT,
			allow: process.env.SANDBOX_EGRESS_ALLOW,
			aiUrl: process.env.SANDBOX_AI_URL,
		});
		logger.info("Started sandbox egress proxy");
	} else if (state === "exited") {
		await startContainer(PROXY_NAME);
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
	await ensureEgressProxy();

	const network = networkName(scope);
	await createInternalNetwork(network);
	// Join the proxy to this project's network (idempotent) so sandboxes on it
	// can reach the proxy — their only route out.
	await connectNetwork(network, PROXY_NAME);

	const ip = await getContainerIpOnNetwork(PROXY_NAME, network);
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
