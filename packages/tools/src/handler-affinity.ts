import dns from "node:dns";

import { logger } from "@meetploy/logger";

import { xxhash64 } from "./xxhash64.js";

/**
 * Pod affinity for internal handler invocations (cron triggers, queue
 * deliveries, timer fires, workflow steps).
 *
 * The edge proxy routes public traffic with `lb_policy spread X-Shard-Key`
 * (caddy-lb-spread): it discovers ready handler pods through the headless
 * Service's A records and rendezvous-hashes the request Host over them with
 * xxhash64(`${ip}:${port}` + host), highest score wins. Internal callers used
 * to go through the ClusterIP Service, which picks a random pod, so every
 * cron/queue/workflow-driven deployment got loaded on every pod. This helper
 * reproduces the edge's ranking so internal work lands on the pod that already
 * serves the deployment's public traffic.
 *
 * Opt in by setting HANDLER_HEADLESS_HOST. Without it (local dev, docker
 * compose) every call goes straight to HANDLER_URL as before.
 */

const DEFAULT_HANDLER_URL = "http://localhost:8081";
const DEFAULT_EDGE_PORT = 8080;
const DEFAULT_INTERNAL_PORT = 8081;
const DEFAULT_CUSTOM_DOMAIN = "ploy.localtest.me";
const DNS_CACHE_TTL_MS = 1_000;
const POD_ATTEMPTS = 2;

export interface HandlerAffinityConfig {
	handlerUrl: string;
	headlessHost: string | undefined;
	edgePort: number;
	internalPort: number;
	customDomain: string;
}

export function getHandlerAffinityConfig(): HandlerAffinityConfig {
	return {
		handlerUrl: process.env.HANDLER_URL || DEFAULT_HANDLER_URL,
		headlessHost: process.env.HANDLER_HEADLESS_HOST || undefined,
		edgePort: Number(process.env.HANDLER_EDGE_PORT) || DEFAULT_EDGE_PORT,
		internalPort:
			Number(process.env.HANDLER_INTERNAL_PORT) || DEFAULT_INTERNAL_PORT,
		customDomain: process.env.CUSTOM_DOMAIN || DEFAULT_CUSTOM_DOMAIN,
	};
}

/**
 * The string the edge hashes for a deployment: the public hostname without a
 * port. Cron bindings store the bare project slug (`project.deploymentUrl`),
 * so it is widened to the canonical `<slug>.<CUSTOM_DOMAIN>` host; queue,
 * timer and workflow rows already carry the full runtime host.
 */
export function canonicalHandlerHost(
	host: string,
	customDomain = getHandlerAffinityConfig().customDomain,
): string {
	const hostname = host.trim().toLowerCase().split(":")[0];
	if (hostname === "" || hostname.includes(".")) {
		return hostname;
	}
	return `${hostname}.${customDomain}`;
}

/**
 * Rendezvous ranking identical to Caddy's `hostByHashing` and
 * caddy-lb-spread's `pickTopK`: score = xxhash64(upstream.Dial + key) where
 * Dial is `<ip>:<edge port>`, highest score first. Ties keep input order
 * (Caddy compares with a strict `>`, so the earlier upstream wins).
 */
export function rankHandlerPods(
	ips: readonly string[],
	host: string,
	edgePort: number,
): string[] {
	return ips
		.map((ip, index) => ({
			ip,
			index,
			score: xxhash64(`${ip}:${edgePort}${host}`),
		}))
		.sort((a, b) => {
			if (a.score === b.score) {
				return a.index - b.index;
			}
			return a.score > b.score ? -1 : 1;
		})
		.map((entry) => entry.ip);
}

let podCache: { host: string; ips: string[]; expiresAt: number } | undefined;
let podLookup: Promise<string[]> | undefined;

export function resetHandlerPodCache(): void {
	podCache = undefined;
	podLookup = undefined;
}

/**
 * Ready handler pod IPs from the headless Service, cached for about a second
 * like the edge's `dynamic a { refresh 1s }`. Lookups that fail or return
 * nothing yield an empty list so callers fall back to the ClusterIP.
 */
export async function resolveHandlerPods(
	headlessHost: string,
	now = Date.now(),
): Promise<string[]> {
	if (podCache && podCache.host === headlessHost && podCache.expiresAt > now) {
		return podCache.ips;
	}
	if (podLookup) {
		return await podLookup;
	}

	podLookup = dns.promises
		.resolve4(headlessHost)
		.then((ips) => {
			podCache = {
				host: headlessHost,
				ips: [...ips].sort(),
				expiresAt: Date.now() + DNS_CACHE_TTL_MS,
			};
			return podCache.ips;
		})
		.catch((error: unknown) => {
			logger.warn("Handler headless DNS lookup failed, using HANDLER_URL", {
				headlessHost,
				error: error instanceof Error ? error.message : String(error),
			});
			podCache = {
				host: headlessHost,
				ips: [],
				expiresAt: Date.now() + DNS_CACHE_TTL_MS,
			};
			return podCache.ips;
		})
		.finally(() => {
			podLookup = undefined;
		});

	return await podLookup;
}

/**
 * Base URLs to try for a deployment host, in order: the pod the edge routes
 * the host to, the next-ranked pod, then the ClusterIP Service (HANDLER_URL).
 */
export async function resolveHandlerInternalUrls(
	host: string,
	config = getHandlerAffinityConfig(),
): Promise<string[]> {
	if (!config.headlessHost) {
		return [config.handlerUrl];
	}

	const ips = await resolveHandlerPods(config.headlessHost);
	if (ips.length === 0) {
		return [config.handlerUrl];
	}

	const key = canonicalHandlerHost(host, config.customDomain);
	const ranked = rankHandlerPods(ips, key, config.edgePort).slice(
		0,
		POD_ATTEMPTS,
	);
	return [
		...ranked.map((ip) => `http://${ip}:${config.internalPort}`),
		config.handlerUrl,
	];
}

export async function resolveHandlerInternalUrl(host: string): Promise<string> {
	const [url] = await resolveHandlerInternalUrls(host);
	return url;
}

/**
 * `fetch` against the handler's internal socket with pod affinity for `host`.
 * A connection-level failure (refused, unreachable, connect timeout — anything
 * that rejects before a response) moves on to the next candidate; an HTTP
 * response of any status is returned as-is. The caller's own abort signal is
 * honoured and never retried. `onNextCandidate` is called before each move, as
 * the candidate left behind may have received the request.
 */
export async function handlerInternalFetch(
	host: string,
	path: string,
	init: RequestInit = {},
	onNextCandidate?: () => void,
): Promise<Response> {
	const urls = await resolveHandlerInternalUrls(host);
	let lastError: unknown;

	for (let index = 0; index < urls.length; index++) {
		const url = `${urls[index]}${path}`;
		const startedAt = Date.now();
		try {
			return await fetch(url, init);
		} catch (error) {
			lastError = error;
			if (init.signal?.aborted || index === urls.length - 1) {
				throw error;
			}
			logger.warn("Handler pod unreachable, trying next candidate", {
				host,
				url,
				code: (error as { cause?: { code?: string } }).cause?.code,
				elapsedMs: Date.now() - startedAt,
				next: urls[index + 1],
				error: error instanceof Error ? error.message : String(error),
			});
			onNextCandidate?.();
		}
	}

	throw lastError;
}
