import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { connect, type AddressInfo } from "node:net";

import { afterEach, describe, expect, test, vi } from "vitest";

import type * as nodeDns from "node:dns";
import type * as nodeNet from "node:net";

const require = createRequire(import.meta.url);
const { isBlockedIp, buildAllowlist, isAllowlisted, startServer } =
	require("./egress-proxy.cjs") as {
		isBlockedIp: (ip: string) => boolean;
		buildAllowlist: (allow?: string) => Set<string>;
		isAllowlisted: (host: string, port: string, allow: Set<string>) => boolean;
		startServer: (options: {
			port: number;
			allow: string;
			aiUrl: string;
		}) => Server;
	};
const dns = require("node:dns") as typeof nodeDns;
const net = require("node:net") as typeof nodeNet;

describe("isBlockedIp", () => {
	test("blocks private, loopback, link-local and metadata", () => {
		for (const ip of [
			"10.0.0.5",
			"172.16.4.4",
			"172.31.255.255",
			"192.168.1.1",
			"127.0.0.1",
			"169.254.169.254", // cloud metadata
			"100.64.0.1", // CGNAT
			"0.0.0.0",
			"::1",
			"fe80::1",
			"fd00::1",
			"::ffff:10.0.0.1", // IPv4-mapped private
		]) {
			expect(isBlockedIp(ip), ip).toBe(true);
		}
	});

	test("allows public addresses", () => {
		for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700::1"]) {
			expect(isBlockedIp(ip), ip).toBe(false);
		}
	});

	test("fails closed on garbage", () => {
		expect(isBlockedIp("not-an-ip")).toBe(true);
		expect(isBlockedIp("")).toBe(true);
	});
});

describe("allowlist", () => {
	test("parses explicit allow entries with default https port", () => {
		const allow = buildAllowlist("example.com,api.internal:9000");
		expect(isAllowlisted("example.com", "443", allow)).toBe(true);
		expect(isAllowlisted("api.internal", "9000", allow)).toBe(true);
		expect(isAllowlisted("evil.com", "443", allow)).toBe(false);
	});
});

interface Received {
	method: string;
	url: string;
	host: string | undefined;
	upgrade: string | undefined;
	body: string;
}

const servers: Server[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise((resolve) => {
					server.closeAllConnections();
					server.close(resolve);
				}),
		),
	);
});

/** A stub upstream that records what reaches it, and a proxy in front of it. */
async function setup(
	aiUrl: (port: number) => string,
	allow: (port: number) => string = () => "",
) {
	const received: Received[] = [];
	const upstream = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			received.push({
				method: req.method ?? "",
				url: req.url ?? "",
				host: req.headers.host,
				upgrade: req.headers.upgrade,
				body: Buffer.concat(chunks).toString(),
			});
			res.end("upstream ok");
		});
	});
	servers.push(upstream);
	await new Promise<void>((resolve) => {
		upstream.listen(0, "localhost", resolve);
	});
	const upstreamPort = (upstream.address() as AddressInfo).port;
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	const proxy = startServer({
		port: 0,
		allow: allow(upstreamPort),
		aiUrl: aiUrl(upstreamPort),
	});
	servers.push(proxy);
	if (!proxy.listening) {
		await new Promise((resolve) => proxy.once("listening", resolve));
	}
	const proxyPort = (proxy.address() as AddressInfo).port;

	/** Write raw bytes to the proxy and return everything it answers. */
	const raw = (payload: string) =>
		new Promise<string>((resolve, reject) => {
			let answer = "";
			const socket = connect(proxyPort, "127.0.0.1", () => {
				socket.write(payload);
			});
			socket.setTimeout(3000, () => socket.destroy());
			socket.on("data", (chunk: Buffer) => {
				answer += chunk.toString();
			});
			socket.on("error", reject);
			socket.on("close", () => resolve(answer));
		});
	const get = async (target: string, headers = "Host: proxy.test\r\n") => {
		const answer = await raw(
			`GET ${target} HTTP/1.1\r\n${headers}Connection: close\r\n\r\n`,
		);
		return Number(answer.split(" ")[1]);
	};
	return { received, upstream, upstreamPort, proxyPort, raw, get };
}

const aiAt = (path: string) => (port: number) =>
	`http://localhost:${port}${path}`;

describe("AI path", () => {
	test.each(["/ai", "/ai/"])(
		"allows exactly the path and what is below it (%s)",
		async (base) => {
			const { get, received, upstreamPort } = await setup(aiAt(base));
			const at = (path: string) => `http://localhost:${upstreamPort}${path}`;
			for (const path of ["/ai", "/ai/", "/ai/v1/x", "/ai/v1/x?a=%2e%2f"]) {
				expect(await get(at(path)), path).toBe(200);
			}
			expect(received.map(({ url }) => url)).toEqual([
				"/ai",
				"/ai/",
				"/ai/v1/x",
				"/ai/v1/x?a=%2e%2f",
			]);
			for (const path of ["/aix", "/other", "/", "", "/AI/v1/x", "/%61i/x"]) {
				expect(await get(at(path)), path).toBe(403);
			}
			expect(received).toHaveLength(4);
		},
	);

	test("holds a deeper base path", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/base/ai"));
		const at = (path: string) => `http://localhost:${upstreamPort}${path}`;
		expect(await get(at("/base/ai/v1/x"))).toBe(200);
		for (const path of ["/base", "/base/aix", "/base/other", "/ai/v1/x"]) {
			expect(await get(at(path)), path).toBe(403);
		}
		expect(received).toHaveLength(1);
	});

	test.each(["", "/", "//"])(
		"gives an AI URL without a path no exception (%j)",
		async (path) => {
			const { get, received, upstreamPort } = await setup(aiAt(path));
			expect(await get(`http://localhost:${upstreamPort}/v1/x`)).toBe(403);
			expect(await get(`http://localhost:${upstreamPort}/`)).toBe(403);
			expect(received).toEqual([]);
		},
	);
});

describe("AI path reading", () => {
	test("forwards the normalised path it decided on", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		expect(
			await get(`http://localhost:${upstreamPort}/ai/v1/a/../x/./y?q=1`),
		).toBe(200);
		expect(received.map(({ url }) => url)).toEqual(["/ai/v1/x/y?q=1"]);
	});

	test.each([
		"/ai/../other",
		"/ai/v1/../../other",
		"/ai/..",
		"/ai/%2e%2e/other",
		"/ai/.%2E/other",
		"/ai/v1/%2e/x",
		"/ai/..%2fother",
		"/ai%2fv1",
		"/ai/v1%2Fx",
		"/ai/..%5cother",
		"/ai/..\\other",
		"/ai/v1\\x",
		"/ai\\v1",
		"/ai/%252e%252e/other",
		"/ai/v1%252fx",
		"/ai/v1%255Cx",
		"/ai/v1/%25252e",
		"/ai/v1/%25%32%65",
		"/ai/v1/%%32e",
		`/ai/v1/%${"25".repeat(200)}41`,
	])("refuses %s", async (path) => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		expect(await get(`http://localhost:${upstreamPort}${path}`)).toBe(403);
		expect(received).toEqual([]);
	});

	test("keeps other percent-encoding as sent", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		expect(
			await get(`http://localhost:${upstreamPort}/ai/v1/a%20b%3Ac%2541`),
		).toBe(200);
		expect(received.map(({ url }) => url)).toEqual(["/ai/v1/a%20b%3Ac%2541"]);
	});
});

describe("one host", () => {
	test("sends the checked host whatever the client's Host header says", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		const host = `localhost:${upstreamPort}`;
		expect(await get(`http://${host}/ai/v1/x`, "Host: other.test\r\n")).toBe(
			200,
		);
		expect(await get(`http://LOCALHOST:${upstreamPort}/ai/v1/x`)).toBe(200);
		expect(await get(`http://localhost.:${upstreamPort}/ai/v1/x`)).toBe(200);
		expect(await get(`http://user:pass@${host}/ai/v1/x`)).toBe(200);
		expect(received.map((request) => request.host)).toEqual([
			host,
			host,
			host,
			host,
		]);
	});

	test("applies the path rule to every spelling of the host", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		for (const target of [
			`http://LOCALHOST:${upstreamPort}/other`,
			`http://localhost.:${upstreamPort}/other`,
			`http://user:pass@localhost:${upstreamPort}/other`,
			`http://other.test@localhost:${upstreamPort}/other`,
			`https://localhost:${upstreamPort}/other`,
			`http://localhost:${upstreamPort}/http://localhost:${upstreamPort}/ai/v1/x`,
		]) {
			expect(await get(target), target).toBe(403);
		}
		expect(received).toEqual([]);
	});

	test("treats a URL inside the path as part of the path", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		expect(
			await get(`http://localhost:${upstreamPort}/ai/http://other.test/other`),
		).toBe(200);
		expect(received).toMatchObject([
			{
				url: "/ai/http://other.test/other",
				host: `localhost:${upstreamPort}`,
			},
		]);
	});

	test("refuses addresses that stand for the AI host but do not name it", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		for (const host of [
			"127.0.0.1",
			"127.1",
			"2130706433",
			"0x7f000001",
			"0177.0.0.1",
			"[::1]",
			"[::ffff:127.0.0.1]",
		]) {
			expect(await get(`http://${host}:${upstreamPort}/ai/v1/x`), host).toBe(
				403,
			);
		}
		expect(received).toEqual([]);
	});

	test("reads every IP form of an AI host given as an address", async () => {
		const { get, received, upstreamPort } = await setup(
			(port) => `http://127.0.0.1:${port}/ai`,
		);
		for (const host of ["127.0.0.1", "127.1", "0x7f000001"]) {
			expect(await get(`http://${host}:${upstreamPort}/other`), host).toBe(403);
		}
		expect(received).toEqual([]);
	});

	test("refuses schemes that are not http or https", async () => {
		const { get, received, upstreamPort } = await setup(aiAt("/ai"));
		expect(await get(`foo://localhost:${upstreamPort}/ai/v1/x`)).toBe(400);
		expect(received).toEqual([]);
	});

	test("checks every request on a kept-alive connection", async () => {
		const { raw, received, upstreamPort } = await setup(aiAt("/ai"));
		const request = (path: string, connection: string) =>
			`GET http://localhost:${upstreamPort}${path} HTTP/1.1\r\nHost: proxy.test\r\nConnection: ${connection}\r\n\r\n`;
		const answer = await raw(
			request("/ai/v1/x", "keep-alive") + request("/other", "close"),
		);
		expect(answer.match(/HTTP\/1\.1 \d+/g)).toEqual([
			"HTTP/1.1 200",
			"HTTP/1.1 403",
		]);
		expect(received.map(({ url }) => url)).toEqual(["/ai/v1/x"]);
	});

	const inner = "GET /other HTTP/1.1\r\nHost: x\r\n\r\n";
	test.each([
		[
			"both length headers",
			`Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${inner}`,
		],
		[
			"two content lengths",
			`Content-Length: 0\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
		],
		[
			"an unknown transfer coding",
			`Transfer-Encoding: xchunked\r\n\r\n${inner}`,
		],
	])("refuses %s", async (_name, rest) => {
		const { raw, received, upstreamPort } = await setup(aiAt("/ai"));
		const answer = await raw(
			`POST http://localhost:${upstreamPort}/ai/v1/x HTTP/1.1\r\nHost: proxy.test\r\n${rest}`,
		);
		expect(answer).toMatch(/^HTTP\/1\.1 400 /);
		expect(received.map(({ url }) => url)).not.toContain("/other");
	});

	test.each([
		[
			"a chunked body",
			(body: string) =>
				`Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
		],
		[
			"a sized body",
			(body: string) => `Content-Length: ${body.length}\r\n\r\n${body}`,
		],
	])("keeps %s of a GET inside its request", async (_name, frame) => {
		const { raw, received, upstreamPort } = await setup(aiAt("/ai"));
		await raw(
			`GET http://localhost:${upstreamPort}/ai/v1/x HTTP/1.1\r\nHost: proxy.test\r\nConnection: close\r\n${frame(inner)}`,
		);
		expect(received).toMatchObject([{ url: "/ai/v1/x", body: inner }]);
	});

	test("answers an Upgrade request as plain HTTP", async () => {
		const { raw, received, upstream, upstreamPort } = await setup(aiAt("/ai"));
		const upgraded = vi.fn();
		upstream.on("upgrade", (_req, socket) => {
			upgraded();
			socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
		});
		const answer = await raw(
			`GET http://localhost:${upstreamPort}/ai/v1/x HTTP/1.1\r\nHost: proxy.test\r\nConnection: Upgrade, close\r\nUpgrade: websocket\r\n\r\n${inner}`,
		);
		expect(answer).toMatch(/^HTTP\/1\.1 200 /);
		expect(upgraded).not.toHaveBeenCalled();
		expect(received).toMatchObject([{ url: "/ai/v1/x", upgrade: undefined }]);
	});
});

describe("CONNECT", () => {
	const tunnel = (authority: string, path: string) =>
		`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\nGET ${path} HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`;

	test.each(["http", "https"])(
		"refuses a tunnel to a private %s AI host",
		async (scheme) => {
			const { raw, received, upstreamPort } = await setup(
				(port) => `${scheme}://localhost:${port}/ai`,
			);
			for (const host of [
				"localhost",
				"LOCALHOST",
				"localhost.",
				"127.0.0.1",
			]) {
				expect(
					await raw(tunnel(`${host}:${upstreamPort}`, "/ai/v1/x")),
					host,
				).toMatch(/^HTTP\/1\.1 403 /);
			}
			expect(received).toEqual([]);
		},
	);

	test("opens a tunnel to a public https AI host", async () => {
		const { raw, received, upstream, upstreamPort } = await setup(
			(port) => `https://ai.example.test:${port}/ai`,
		);
		const upstreamAddress = (upstream.address() as AddressInfo).address;
		const publicAddress = { address: "93.184.216.34", family: 4 };
		vi.spyOn(dns, "lookup").mockImplementation(((...args: unknown[]) => {
			const callback = args.at(-1) as (...result: unknown[]) => void;
			if (args.length === 3) {
				callback(null, [publicAddress]);
			} else {
				callback(null, publicAddress.address, publicAddress.family);
			}
		}) as unknown as typeof dns.lookup);
		const dialled: string[] = [];
		vi.spyOn(net, "connect").mockImplementation(((
			port: number,
			host: string,
			onConnect: () => void,
		) => {
			dialled.push(host);
			return new net.Socket().connect(port, upstreamAddress, onConnect);
		}) as unknown as typeof net.connect);
		expect(
			await raw(tunnel(`ai.example.test:${upstreamPort}`, "/ai/v1/x")),
		).toMatch(/^HTTP\/1\.1 200 Connection Established/);
		expect(dialled).toEqual([publicAddress.address]);
		expect(received).toHaveLength(1);
	});
});

describe("SANDBOX_EGRESS_ALLOW", () => {
	test("opens the whole host and port, also when it names the AI host", async () => {
		const { get, raw, received, upstreamPort } = await setup(
			aiAt("/ai"),
			(port) => `localhost:${port}`,
		);
		expect(await get(`http://localhost:${upstreamPort}/other`)).toBe(200);
		expect(
			await raw(
				`CONNECT localhost:${upstreamPort} HTTP/1.1\r\nHost: x\r\n\r\nGET /other HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
			),
		).toMatch(/^HTTP\/1\.1 200 Connection Established/);
		expect(received.map(({ url }) => url)).toEqual(["/other", "/other"]);
	});

	test("does not reach another port of that host", async () => {
		const { get, received, upstreamPort } = await setup(
			() => "",
			(port) => `localhost:${port + 1}`,
		);
		expect(await get(`http://localhost:${upstreamPort}/other`)).toBe(403);
		expect(received).toEqual([]);
	});
});

describe("AI traffic", () => {
	test("streams the answer while the upstream is still writing", async () => {
		const { upstream, upstreamPort, proxyPort } = await setup(aiAt("/ai"));
		let finish: () => void = () => undefined;
		upstream.removeAllListeners("request");
		upstream.on("request", (_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: first\n\n");
			finish = () => res.end("data: last\n\n");
		});
		const answer = await new Promise<string>((resolve, reject) => {
			let text = "";
			const socket = connect(proxyPort, "127.0.0.1", () => {
				socket.write(
					`GET http://localhost:${upstreamPort}/ai/v1/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
				);
			});
			socket.on("data", (chunk: Buffer) => {
				text += chunk.toString();
				if (text.includes("data: first") && !text.includes("data: last")) {
					finish();
				}
			});
			socket.on("error", reject);
			socket.on("close", () => resolve(text));
		});
		expect(answer).toContain("data: first");
		expect(answer).toContain("data: last");
	});

	test("passes a large request body through unchanged", async () => {
		const { raw, received, upstreamPort } = await setup(aiAt("/ai"));
		const body = "0123456789abcdef".repeat(512 * 1024);
		const answer = await raw(
			`POST http://localhost:${upstreamPort}/ai/v1/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
		);
		expect(answer).toMatch(/^HTTP\/1\.1 200 /);
		expect(received[0].body === body).toBe(true);
	});
});
