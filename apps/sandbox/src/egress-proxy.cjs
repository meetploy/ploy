/**
 * Filtering forward proxy for Ploy sandboxes.
 *
 * Sandboxes run on an `internal` Docker network with no internet route; their
 * only egress is this proxy (HTTP_PROXY / HTTPS_PROXY). The proxy allows the
 * public internet but DENIES any destination that resolves to a private,
 * loopback, link-local, CGNAT, or cloud-metadata address — except hosts on an
 * explicit allowlist (the Ploy AI endpoint), which are intentionally local.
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

/** Parse "host:port,host2:port2" plus the AI URL into a Set of "host:port". */
function buildAllowlist(rawAllow, aiUrl) {
	const allow = new Set();
	const add = (host, port) => {
		if (host) {
			allow.add(`${host.toLowerCase()}:${port}`);
		}
	};
	for (const entry of (rawAllow ?? "").split(",")) {
		const trimmed = entry.trim();
		if (!trimmed) {
			continue;
		}
		const [host, port] = trimmed.split(":");
		add(host, port ?? "443");
	}
	if (aiUrl) {
		try {
			const url = new URL(aiUrl);
			const port = url.port || (url.protocol === "https:" ? "443" : "80");
			add(url.hostname, port);
		} catch {
			// ignore malformed AI URL
		}
	}
	return allow;
}

function isAllowlisted(host, port, allowlist) {
	return allowlist.has(`${host.toLowerCase()}:${port}`);
}

/**
 * Resolve `host` and decide whether egress is permitted. Calls back with the
 * concrete IP to connect to (pinned, to defeat DNS rebinding) or an error.
 */
function checkDestination(host, port, allowlist, callback) {
	if (isAllowlisted(host, port, allowlist)) {
		// Allowlisted host may legitimately be local; resolve and connect as-is.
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

function startServer(options = {}) {
	const port = Number(options.port ?? process.env.PORT ?? 8080);
	const allowlist = buildAllowlist(
		options.allow ?? process.env.SANDBOX_EGRESS_ALLOW,
		options.aiUrl ?? process.env.SANDBOX_AI_URL,
	);

	const server = http.createServer((req, res) => {
		// Plain HTTP forwarding: req.url is an absolute URI.
		let target;
		try {
			target = new URL(req.url);
		} catch {
			res.writeHead(400).end("bad request");
			return;
		}
		const targetPort = target.port || "80";
		checkDestination(target.hostname, targetPort, allowlist, (err, ip) => {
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
					headers: { ...req.headers, host: target.host },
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

	// HTTPS tunneling via CONNECT host:port.
	server.on("connect", (req, clientSocket, head) => {
		const [host, rawPort] = req.url.split(":");
		const targetPort = rawPort || "443";
		checkDestination(host, targetPort, allowlist, (err, ip) => {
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
			`[ploy-egress] listening on ${port}; allowlist=${[...allowlist].join(",") || "(none)"}`,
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
