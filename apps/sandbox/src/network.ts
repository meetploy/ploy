import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { logger } from "@meetploy/logger";
import {
	connectNetwork,
	containerLabel,
	containerNetworks,
	containerState,
	createInternalNetwork,
	disconnectNetwork,
	getContainerIpOnNetwork,
	removeContainer,
	renameContainer,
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
const PROXY_CONFIG_LABEL = "ploy.egress.config";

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
 * Start a proxy with the current script and settings and let it take over the
 * networks of the one it replaces. A running sandbox has the proxy's address in
 * its environment, so the new proxy takes the same address on each.
 */
async function installEgressProxy(
	proxyName: string,
	config: { allow?: string; aiUrl?: string },
	configHash: string,
): Promise<void> {
	const nextName = `${proxyName}-next`;
	// A leftover `-next` is an interrupted takeover that may hold networks already.
	const networks = {
		...(await containerNetworks(nextName)),
		...(await containerNetworks(proxyName)),
	};
	await removeContainer(nextName);
	ensureProxyScript();
	await runEgressProxy({
		name: nextName,
		image: PROXY_IMAGE,
		network: "bridge",
		scriptHostPath: PROXY_SCRIPT_PATH,
		port: PROXY_PORT,
		labels: { [PROXY_CONFIG_LABEL]: configHash },
		...config,
	});
	for (const [network, ip] of Object.entries(networks)) {
		if (network === "bridge") {
			continue;
		}
		await disconnectNetwork(network, proxyName);
		await connectNetwork(network, nextName, ip);
		const nextIp = await getContainerIpOnNetwork(nextName, network);
		if (ip && nextIp !== ip) {
			logger.warn(
				"Sandbox egress proxy changed address; running sandboxes on this network have no egress until they are suspended and resumed",
				{ network, previousIp: ip, ip: nextIp },
			);
		}
	}
	await removeContainer(proxyName);
	await renameContainer(nextName, proxyName);
	logger.info("Started sandbox egress proxy");
}

async function startEgressProxy(
	proxyName: string,
	build: boolean,
): Promise<void> {
	const config = {
		allow: build ? "" : process.env.SANDBOX_EGRESS_ALLOW,
		aiUrl: build ? "" : process.env.SANDBOX_AI_URL,
	};
	const configHash = createHash("sha256")
		.update(
			JSON.stringify([
				readFileSync(BUNDLED_SCRIPT_PATH, "utf8"),
				PROXY_SCRIPT_PATH,
				PROXY_IMAGE,
				PROXY_PORT,
				config.allow ?? "",
				config.aiUrl ?? "",
			]),
		)
		.digest("hex");
	if ((await containerLabel(proxyName, PROXY_CONFIG_LABEL)) === configHash) {
		if ((await containerState(proxyName)) === "running") {
			return;
		}
		try {
			await startContainer(proxyName);
			return;
		} catch (error) {
			// A pinned address can be taken while the proxy is down.
			logger.warn("Could not start the sandbox egress proxy; replacing it", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	await installEgressProxy(proxyName, config, configHash);
}

const startingProxies = new Map<string, Promise<void>>();

/**
 * Ensure the singleton egress proxy is running with the current script and
 * settings (on the bridge, for internet). Concurrent launches share one start.
 */
export function ensureEgressProxy(build = false): Promise<void> {
	const proxyName = build ? `${PROXY_NAME}-build` : PROXY_NAME;
	const starting =
		startingProxies.get(proxyName) ??
		startEgressProxy(proxyName, build).finally(() =>
			startingProxies.delete(proxyName),
		);
	startingProxies.set(proxyName, starting);
	return starting;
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
