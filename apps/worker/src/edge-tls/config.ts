import { getEdgeCnameTargets, getPlatformDomain } from "@meetploy/shared";

import { parseGatewayServingProfile } from "./serving-profile.js";

import type { GatewayServingProfile } from "./serving-profile.js";

export interface EdgeTlsConfig {
	gcpProject: string;
	/** Certificate Manager map attached to the Gateway. */
	certificateMap: string;
	/** Bucket and key prefix of Caddy's certmagic-s3 storage. */
	storageBucket: string;
	storagePrefix: string;
	/** Caddy Service that issues certificates on demand during a handshake. */
	issuerHost: string;
	issuerPort: number;
	platformDomain: string;
	/** CNAME targets that route to the edge, newest first. */
	cnameTargets: string[];
	/** Every public IP of every edge (Caddy and Gateway). */
	edgeIps: Set<string>;
	dnsResolvers: string[];
	/** Upper bound on certificate uploads per sync run (API write quota). */
	maxUploadsPerRun: number;
	/** How long a removed hostname keeps its certificate before deletion. */
	removalGraceMs: number;
	/**
	 * Granted Certificate Manager quota for self-managed certificates (one per
	 * hostname). Used to warn before new domains stop getting certificates.
	 */
	certificateQuota: number;
	servingProfile?: GatewayServingProfile | null;
}

function list(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name];
	if (!value) {
		throw new Error(`${name} is required when WORKER_MODE=edge-tls`);
	}
	return value;
}

export function loadEdgeTlsConfig(
	env: NodeJS.ProcessEnv = process.env,
): EdgeTlsConfig {
	const edgeIps = list(env.PLOY_EDGE_IPS);
	if (edgeIps.length === 0) {
		throw new Error("PLOY_EDGE_IPS is required when WORKER_MODE=edge-tls");
	}

	return {
		servingProfile: parseGatewayServingProfile(
			env.PLOY_EDGE_TLS_SERVING_PROFILE,
		),
		gcpProject:
			env.PLOY_EDGE_TLS_GCP_PROJECT ?? required(env, "GOOGLE_CLOUD_PROJECT"),
		certificateMap: env.PLOY_EDGE_TLS_CERTIFICATE_MAP ?? "ploy-edge",
		storageBucket: required(env, "PLOY_EDGE_TLS_STORAGE_BUCKET"),
		storagePrefix: (env.PLOY_EDGE_TLS_STORAGE_PREFIX ?? "caddy").replace(
			/^\/+|\/+$/g,
			"",
		),
		issuerHost:
			env.PLOY_EDGE_TLS_ISSUER_HOST ??
			"ploy-proxy-internal.default.svc.cluster.local",
		issuerPort: Number(env.PLOY_EDGE_TLS_ISSUER_PORT ?? "443"),
		platformDomain: getPlatformDomain(env),
		cnameTargets: getEdgeCnameTargets(env),
		edgeIps: new Set(edgeIps),
		dnsResolvers:
			list(env.PLOY_EDGE_TLS_DNS_RESOLVERS).length > 0
				? list(env.PLOY_EDGE_TLS_DNS_RESOLVERS)
				: ["8.8.8.8", "1.1.1.1"],
		maxUploadsPerRun: Number(env.PLOY_EDGE_TLS_MAX_UPLOADS_PER_RUN ?? "60"),
		removalGraceMs: Number(env.PLOY_EDGE_TLS_REMOVAL_GRACE_MS ?? "600000"),
		certificateQuota: Number(env.PLOY_EDGE_TLS_CERTIFICATE_QUOTA ?? "1000"),
	};
}

let cached: EdgeTlsConfig | null = null;

export function getEdgeTlsConfig(): EdgeTlsConfig {
	cached ??= loadEdgeTlsConfig();
	return cached;
}

/** The two platform hostnames Caddy manages without on-demand issuance. */
export function platformHostnames(config: EdgeTlsConfig): string[] {
	return [config.platformDomain, `*.${config.platformDomain}`];
}
