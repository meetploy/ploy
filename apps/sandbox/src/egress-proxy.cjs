/**
 * Filtering forward proxy for Ploy sandboxes.
 *
 * Sandboxes run on an `internal` Docker network with no internet route; their
 * only egress is this proxy (HTTP_PROXY / HTTPS_PROXY). The proxy allows the
 * public internet but DENIES any destination that resolves to a private,
 * loopback, link-local, CGNAT, or cloud-metadata address. Two settings allow a
 * local destination: SANDBOX_EGRESS_ALLOW opens a whole host:port, and an
 * http:// SANDBOX_AI_URL opens its path on its host:port.
 *
 * This file is both the container runtime (run directly with node) and a
 * module required by net tests. No external dependencies.
 */
const http = require("node:http");
const net = require("node:net");
const dns = require("node:dns");

function parseIpv4(ip) {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) {
		return null;
	}
	const octets = m.slice(1).map(Number);
	if (octets.some((o) => o > 255)) {
		return null;
	}
	return (
		((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3]
	);
}

function inCidr(value, base, bits) {
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	return (value & mask) === (parseIpv4(base) & mask);
}

function isBlockedIpv4(ip) {
	const value = parseIpv4(ip);
	if (value === null) {
		return true; // unparseable → fail closed
	}
	return (
		inCidr(value, "0.0.0.0", 8) || // "this" network / unspecified
		inCidr(value, "10.0.0.0", 8) || // private
		inCidr(value, "100.64.0.0", 10) || // CGNAT
		inCidr(value, "127.0.0.0", 8) || // loopback
		inCidr(value, "169.254.0.0", 16) || // link-local + cloud metadata
		inCidr(value, "172.16.0.0", 12) || // private
		inCidr(value, "192.0.0.0", 24) || // IETF protocol assignments
		inCidr(value, "192.168.0.0", 16) || // private
		inCidr(value, "198.18.0.0", 15) || // benchmarking
		inCidr(value, "255.255.255.255", 32) // broadcast
	);
}

function isBlockedIp(ip) {
	if (!ip) {
		return true;
	}
	const normalized = ip.toLowerCase();
	// IPv4-mapped IPv6 (::ffff:a.b.c.d) → classify the embedded IPv4.
	const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(
		normalized,
	);
	if (mapped) {
		return isBlockedIpv4(mapped[1]);
	}
	if (normalized.includes(":")) {
		if (normalized === "::1" || normalized === "::") {
			return true; // loopback / unspecified
		}
		if (normalized.startsWith("fe80")) {
			return true; // link-local
		}
		// Unique-local fc00::/7 → first byte 0xfc or 0xfd.
		if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
			return true;
		}
		return false; // other IPv6 treated as public
	}
	return isBlockedIpv4(normalized);
}

/** One spelling per host: lower case, without the trailing dot. */
function canonicalHost(host) {
	return host.toLowerCase().replace(/\.$/, "");
}

/** Parse "host:port,host2:port2" into a Set of "host:port". */
function buildAllowlist(rawAllow) {
	const allow = new Set();
	for (const entry of (rawAllow ?? "").split(",")) {
		const [host, port] = entry.trim().split(":");
		if (host) {
			allow.add(`${canonicalHost(host)}:${port ?? "443"}`);
		}
	}
	return allow;
}

function isAllowlisted(host, port, allowlist) {
	return allowlist.has(`${canonicalHost(host)}:${port}`);
}

/**
 * The host, port and path that SANDBOX_AI_URL opens, or null when there is no
 * path the proxy can hold a request to: a URL without one, or an https:// URL,
 * whose requests arrive as tunnels.
 */
function parseAiEndpoint(aiUrl) {
	if (!aiUrl || !URL.canParse(aiUrl)) {
		return null;
	}
	const url = new URL(aiUrl);
	const path = url.pathname.replace(/\/+$/, "");
	if (url.protocol !== "http:" || !path) {
		return null;
	}
	return { host: canonicalHost(url.hostname), port: url.port || "80", path };
}

const MAX_DECODE_ROUNDS = 5;

/**
 * Whether decoding the path, once or repeatedly, reveals a dot, slash or
 * backslash that was not visible, or the path has a backslash at all. Servers
 * differ in how they read those, so such a path has no single meaning.
 */
function hasAmbiguousPath(rawPath) {
	if (rawPath.includes("\\")) {
		return true;
	}
	const separators = (value) => value.match(/[./\\]/g)?.length ?? 0;
	let path = rawPath;
	for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
		const decoded = path.replace(/%([0-9a-f]{2})/gi, (_match, hex) =>
			String.fromCharCode(parseInt(hex, 16)),
		);
		if (decoded === path) {
			return false;
		}
		if (separators(decoded) > separators(path)) {
			return true;
		}
		path = decoded;
	}
	return true;
}

/** Whether a request may use the AI endpoint, given its raw and parsed URL. */
function isAiPath(rawUrl, pathname, aiPath) {
	return (
		!hasAmbiguousPath(rawUrl.split(/[?#]/, 1)[0]) &&
		(pathname === aiPath || pathname.startsWith(`${aiPath}/`))
	);
}

/**
 * Resolve `host` and decide whether egress is permitted. Calls back with the
 * concrete IP to connect to (pinned, to defeat DNS rebinding) or an error.
 * `allowLocal` is set for destinations a setting opens.
 */
function checkDestination(host, allowLocal, callback) {
	if (allowLocal) {
		dns.lookup(host, (err, address) => {
			if (err) {
				callback(err);
				return;
			}
			callback(null, address);
		});
		return;
	}
	dns.lookup(host, { all: true }, (err, addresses) => {
		if (err || addresses.length === 0) {
			callback(err ?? new Error("no addresses"));
			return;
		}
		const blocked = addresses.find((a) => isBlockedIp(a.address));
		if (blocked) {
			callback(new Error(`blocked address ${blocked.address}`));
			return;
		}
		callback(null, addresses[0].address);
	});
}

/**
 * Request headers for the upstream: the checked host, and no protocol switch,
 * after which the proxy could not read the requests on the connection.
 */
function upstreamHeaders(headers, host) {
	const forwarded = { ...headers, host };
	if (forwarded.upgrade !== undefined) {
		delete forwarded.upgrade;
		delete forwarded.connection;
	}
	return forwarded;
}

function startServer(options = {}) {
	const port = Number(options.port ?? process.env.PORT ?? 8080);
	const allowlist = buildAllowlist(
		options.allow ?? process.env.SANDBOX_EGRESS_ALLOW,
	);
	const ai = parseAiEndpoint(options.aiUrl ?? process.env.SANDBOX_AI_URL);

	const server = http.createServer((req, res) => {
		// Plain HTTP forwarding: req.url is an absolute URI.
		let target;
		try {
			target = new URL(req.url);
		} catch {
			res.writeHead(400).end("bad request");
			return;
		}
		if (target.protocol !== "http:" && target.protocol !== "https:") {
			res.writeHead(400).end("bad request");
			return;
		}
		const host = canonicalHost(target.hostname);
		const targetPort = target.port || "80";
		let allowLocal = isAllowlisted(host, targetPort, allowlist);
		if (!allowLocal && ai?.host === host && ai.port === targetPort) {
			if (!isAiPath(req.url, target.pathname, ai.path)) {
				res.writeHead(403).end("egress blocked");
				return;
			}
			allowLocal = true;
		}
		checkDestination(host, allowLocal, (err, ip) => {
			if (err) {
				res.writeHead(403).end("egress blocked");
				return;
			}
			const proxyReq = http.request(
				{
					host: ip,
					port: Number(targetPort),
					method: req.method,
					path: target.pathname + target.search,
					headers: upstreamHeaders(
						req.headers,
						target.port ? `${host}:${target.port}` : host,
					),
				},
				(proxyRes) => {
					res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
					proxyRes.pipe(res);
				},
			);
			proxyReq.on("error", () => res.writeHead(502).end("upstream error"));
			req.pipe(proxyReq);
		});
	});

	// HTTPS tunneling via CONNECT host:port. A tunnel hides the path, so the AI
	// endpoint opens nothing here: its host follows the rule for every host.
	server.on("connect", (req, clientSocket, head) => {
		const [rawHost, rawPort] = req.url.split(":");
		const host = canonicalHost(rawHost);
		const targetPort = rawPort || "443";
		const allowLocal = isAllowlisted(host, targetPort, allowlist);
		checkDestination(host, allowLocal, (err, ip) => {
			if (err) {
				clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
				clientSocket.end();
				return;
			}
			const upstream = net.connect(Number(targetPort), ip, () => {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				upstream.write(head);
				upstream.pipe(clientSocket);
				clientSocket.pipe(upstream);
			});
			upstream.on("error", () => clientSocket.end());
			clientSocket.on("error", () => upstream.end());
		});
	});

	server.listen(port, () => {
		// eslint-disable-next-line no-console
		console.log(
			`[ploy-egress] listening on ${port}; allowlist=${[...allowlist].join(",") || "(none)"}; ai=${ai ? `${ai.host}:${ai.port}${ai.path}` : "(none)"}`,
		);
	});
	return server;
}

module.exports = {
	isBlockedIp,
	isBlockedIpv4,
	buildAllowlist,
	isAllowlisted,
	startServer,
};

if (require.main === module) {
	startServer();
}
