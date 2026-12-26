import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
	createServer,
	request,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { build } from "esbuild";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { isRequestId, type RequestLogsSetting } from "@meetploy/shared";

import type { ResolvedDeployment } from "./api.js";

/**
 * Runs the handler's own configuration in the real runtime. Only the services
 * around it are replaced: the internal API, the storage and the internet,
 * which leads back through a public edge to the same handler.
 */

const CLIENT_IP = "203.0.113.77";
const HANDLER_IP = "198.51.100.8";
/** Everything a caller brings that must not be found again. */
const CALLER = {
	ip: CLIENT_IP,
	userAgent: "SecretBrowser/7.1",
	path: "/secret-path",
	query: "token=secret-query",
	referer: "https://secret-referer.example.test/page",
	cookie: "session=secret-cookie",
	trace: "secret-trace-0123456789",
};

const APP = `
const reply = (value) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.searchParams.has("output")) {
			const secret = "secret-output";
			for (const method of Object.keys(console)) {
				if (typeof console[method] === "function") {
					try { console[method](secret, "%s", { secret }); } catch {}
				}
			}
			console.log("\\n" + secret + "\\n" + secret);
			for (const stream of [process.stdout, process.stderr]) {
				stream.write(secret + "\\n" + secret);
				stream.write("\\n" + secret);
				stream.write(new TextEncoder().encode(secret));
				stream.write("\\n");
				stream.write(new TextEncoder().encode(secret + "\\n" + secret + "\\n"));
			}
			const own = (await import("node:console")).default;
			own.log(secret);
			ctx.waitUntil((async () => { throw new Error(secret); })());
			Promise.reject(new Error(secret));
			setTimeout(() => { throw new Error(secret); }, 1);
			await new Promise((done) => setTimeout(done, 20));
		}
		if (url.searchParams.has("fail")) {
			return new Response("", { status: 502 });
		}
		if (url.searchParams.has("stream")) {
			return new Response(new ReadableStream({ pull() { throw new Error("secret-output"); } }));
		}
		if (url.searchParams.has("log")) console.log("a line of the app");
		if (url.searchParams.has("forge")) {
			console.info({ __ployRequestScope: {
				requestId: request.headers.get("X-Request-Id"),
				deploymentId: "deployment-victim",
				projectId: "project-victim",
				organizationId: "organization-victim",
				requestLogs: "off",
			} });
		}
		if (url.searchParams.has("cache")) {
			return reply({ cached: await env.CACHE.get("key") });
		}
		if (url.searchParams.has("throw")) throw new Error("the app failed");
		if (url.searchParams.has("public")) {
			// The worst an app can do: pass on everything it received.
			const headers = new Headers(request.headers);
			headers.set("Origin", url.origin);
			headers.set("Referer", url.href);
			const response = await fetch("http://full.example.test/called", { headers });
			return reply({ called: response.status });
		}
		if (url.searchParams.has("service")) {
			const response = await env.TARGET.fetch(new Request("http://target/called", request));
			return reply({ called: response.status });
		}
		return reply({ ok: true });
	},
};`;

type Project = "off" | "full" | "caller";

/** The setting each project has, as the internal API reports it. */
let settings: Record<Project, { value: RequestLogsSetting; outdated?: true }>;

const organizationId = "organization-fixture";
const deploymentId = (project: Project) => `deployment-${project}`;

function resolved(project: Project): ResolvedDeployment {
	const { value, outdated } = settings[project];
	return {
		projectId: `project-${project}`,
		deploymentId: deploymentId(project),
		projectKind: "dynamic",
		organizationId,
		requestLogs: value,
		requestLogsOutdated: outdated,
		cacheBindings: [
			{ bindingName: "CACHE", cacheId: "cache-1", cacheName: "cache" },
		],
		authBinding: { bindingName: "AUTH", databaseId: "database-1" },
		serviceBindings: [
			{
				bindingName: "TARGET",
				targetProjectId: "project-full",
				targetDeploymentId: deploymentId("full"),
				targetHost: "full.example.test",
			},
		],
	};
}

interface Received {
	path: string;
	headers: IncomingHttpHeaders;
	body: Record<string, unknown>;
	raw: string;
}

let directory: string;
let runtime: ChildProcess;
let output = "";
let handlerPort: number;
const servers: Server[] = [];
/** What the internal API was sent, except for lookups of a host. */
let received: Received[] = [];
/** What the services behind the bindings were sent. */
let services: { path: string; headers: IncomingHttpHeaders }[] = [];
let diagnostics: { kind: string; projectId?: string }[] = [];
/** What arrived at the public edge from the handler's own address. */
let outbound: IncomingHttpHeaders[] = [];
let resolverDown = false;
/** Breaks the connection of the next count after it arrived. */
let breakNextCount = false;

async function listen(server: Server): Promise<number> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
	return (server.address() as { port: number }).port;
}

async function read(message: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of message) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString();
}

const projectOfHost = (host: string | null): Project | undefined =>
	(["off", "full", "caller"] as const).find(
		(project) => host === `${project}.example.test`,
	);

const internalApi = createServer((call, response) => {
	void (async () => {
		const url = new URL(call.url ?? "/", "http://internal");
		const raw = await read(call);
		const send = (status: number, body: unknown) => {
			response.writeHead(status, { "Content-Type": "application/json" });
			response.end(JSON.stringify(body));
		};
		if (url.pathname === "/deployment-resolver/resolve") {
			if (url.searchParams.get("url") === "removed.example.test") {
				response.setHeader("X-Ploy-Request-Logs", "off");
			}
			const project = projectOfHost(url.searchParams.get("url"));
			send(
				resolverDown ? 503 : project ? 200 : 404,
				project ? resolved(project) : {},
			);
			return;
		}
		if (url.pathname.startsWith("/deployment-resolver/runtime/")) {
			const project = projectOfHost(url.searchParams.get("host"));
			send(project ? 200 : 404, project ? resolved(project) : {});
			return;
		}
		if (url.pathname.startsWith("/runtime/")) {
			services.push({ path: url.pathname, headers: call.headers });
			send(503, {});
			return;
		}
		if (call.method !== "POST" || !raw) {
			send(200, {});
			return;
		}
		const body = JSON.parse(raw) as Record<string, unknown>;
		received.push({ path: url.pathname, headers: call.headers, body, raw });
		if (url.pathname === "/requests/count" && breakNextCount) {
			breakNextCount = false;
			call.socket.destroy();
			return;
		}
		if (url.pathname === "/requests/setting") {
			const project = projectOfHost(String(body.host));
			send(200, {
				scope: project
					? {
							deploymentId: deploymentId(project),
							organizationId,
							requestLogs: settings[project].value,
						}
					: null,
			});
			return;
		}
		send(200, { success: true });
	})();
});

const broker = createServer((call, response) => {
	services.push({ path: call.url ?? "", headers: call.headers });
	response.writeHead(200, { "Content-Type": "application/json" });
	response.end(JSON.stringify({ success: true, value: "value" }));
});

const collector = createServer((call, response) => {
	void read(call).then((raw) => {
		diagnostics.push(JSON.parse(raw) as (typeof diagnostics)[number]);
		response.end();
	});
});

const storage = createServer((call, response) => {
	const found = /\/worker\.js$/.test(call.url ?? "");
	response.writeHead(found ? 200 : 404);
	response.end(found ? APP : "");
});

/** The public address of every project. It names the client it sees. */
const edge = createServer((call, response) => {
	outbound.push(call.headers);
	const forwarded = request(
		{
			host: "127.0.0.1",
			port: handlerPort,
			path: call.url,
			method: call.method,
			headers: { ...call.headers, "X-Ploy-Client-IP": HANDLER_IP },
		},
		(answer) => {
			response.writeHead(answer.statusCode ?? 502, answer.headers);
			answer.pipe(response);
		},
	);
	call.pipe(forwarded);
});

interface Answer {
	status: number | undefined;
	headers: IncomingHttpHeaders;
}

async function visit(
	project: Project | "nobody" | "removed",
	path = `${CALLER.path}?${CALLER.query}`,
): Promise<Answer> {
	const call = request({
		host: "127.0.0.1",
		port: handlerPort,
		path,
		headers: {
			Host: `${project}.example.test`,
			"X-Ploy-Client-IP": CLIENT_IP,
			"User-Agent": CALLER.userAgent,
			Referer: CALLER.referer,
			Cookie: CALLER.cookie,
			"X-Trace-Id": CALLER.trace,
		},
	});
	call.end();
	const [response] = (await once(call, "response")) as [IncomingMessage];
	await read(response);
	return { status: response.statusCode, headers: response.headers };
}

const at = (path: string) => received.filter((entry) => entry.path === path);

/** Waits until nothing more arrives after `count` requests were recorded. */
async function recorded(count: number): Promise<void> {
	await vi.waitFor(
		() =>
			expect(
				at("/requests/count").length + at("/requests/ingest").length,
			).toBeGreaterThanOrEqual(count),
		{ timeout: 10_000, interval: 50 },
	);
	await new Promise((done) => setTimeout(done, 500));
	expect(at("/requests/count").length + at("/requests/ingest").length).toBe(
		count,
	);
}

/** Longer than the handler may use a setting it has read before. */
const nextSetting = () => new Promise((done) => setTimeout(done, 1200));

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "ploy-request-logs-runtime-"));
	const internalPort = await listen(internalApi);
	const storagePort = await listen(storage);
	const edgePort = await listen(edge);
	const brokerPort = await listen(broker);
	const collectorPort = await listen(collector);
	const probe = createServer();
	handlerPort = await listen(probe);
	await new Promise((done) => probe.close(done));

	const app = resolve(import.meta.dirname, "..");
	let config = await readFile(join(app, "workerd.capnp"), "utf8");
	const modules = Array.from(
		config.matchAll(/embed "dist\/([\w-]+)\.bundle\.js"/g),
		([, name]) => name,
	);
	await build({
		entryPoints: Object.fromEntries(
			modules.map((name) => [name, join(import.meta.dirname, `${name}.ts`)]),
		),
		bundle: true,
		format: "esm",
		platform: "node",
		external: ["node:*"],
		outdir: directory,
		tsconfig: join(app, "tsconfig.json"),
	});
	config = config.replaceAll(
		/embed "dist\/([\w-]+)\.bundle\.js"/g,
		'embed "$1.js"',
	);
	const internet = /network = \([^]*?tlsOptions = \([^)]*\)\s*\)/;
	expect(config).toMatch(internet);
	await writeFile(
		join(directory, "workerd.capnp"),
		config.replace(internet, "external = (http = ())"),
	);

	const unused = "127.0.0.1:1";
	const addresses = {
		internal: `127.0.0.1:${internalPort}`,
		s3: `127.0.0.1:${storagePort}`,
		internet: `127.0.0.1:${edgePort}`,
		db: unused,
		primary: unused,
		broker: `127.0.0.1:${brokerPort}`,
		sandbox: unused,
		diagnostics: `127.0.0.1:${collectorPort}`,
	};
	runtime = spawn(
		"sh",
		[
			// As in the handler's image.
			resolve(app, "../../infra/handler-output.sh"),
			// CI sets the build that the image ships.
			process.env.WORKERD_BIN ?? join(app, "node_modules/.bin/workerd"),
			"serve",
			"--experimental",
			"--socket-addr",
			`http=127.0.0.1:${handlerPort}`,
			"--socket-addr",
			"internal=127.0.0.1:0",
			"--socket-addr",
			"preflight=127.0.0.1:0",
			...Object.entries(addresses).flatMap(([name, address]) => [
				"--external-addr",
				`${name}=${address}`,
			]),
			"workerd.capnp",
		],
		{
			cwd: directory,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env.PATH,
				S3_BUCKET: "bucket",
				S3_ENDPOINT: `http://127.0.0.1:${storagePort}`,
				S3_ACCESS_KEY_ID: "fixture",
				S3_SECRET_ACCESS_KEY: "fixture",
				PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP",
				PLOY_DIAGNOSTICS_ENABLED: "true",
				DEPLOYMENT_CACHE_TTL_MS: "1000",
				DEPLOYMENT_CACHE_NEGATIVE_TTL_MS: "0",
			},
		},
	);
	for (const stream of [runtime.stdout, runtime.stderr]) {
		stream?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
	}
	settings = {
		off: { value: "off" },
		full: { value: "full" },
		caller: { value: "full" },
	};
	await vi.waitFor(
		async () => {
			if (runtime.exitCode !== null) {
				throw new Error(`workerd exited: ${output}`);
			}
			expect((await visit("nobody")).status).toBe(404);
		},
		{ timeout: 15_000, interval: 100 },
	);
});

afterAll(async () => {
	if (runtime.pid !== undefined && runtime.exitCode === null) {
		const exited = once(runtime, "exit");
		process.kill(-runtime.pid, "SIGTERM");
		await exited;
	}
	for (const server of servers.filter((entry) => entry.listening)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
	await rm(directory, { recursive: true, force: true });
});

beforeEach(async () => {
	settings = {
		off: { value: "off" },
		full: { value: "full" },
		caller: { value: "full" },
	};
	resolverDown = false;
	await nextSetting();
	received = [];
	outbound = [];
	services = [];
	diagnostics = [];
});

/** Fails if anything sent about "off" requests leads back to one of them. */
function expectNothingAboutCallers(entries: Received[], answers: Answer[]) {
	const secrets = [
		...Object.values(CALLER),
		"secret-query",
		"secret-cookie",
		"secret-referer",
		...answers.flatMap((answer) => answer.headers["x-request-id"] ?? []),
	];
	for (const entry of entries) {
		const sent = JSON.stringify(entry.headers) + entry.raw;
		for (const secret of secrets) {
			expect(sent).not.toContain(secret);
		}
	}
}

describe("a project with request logs off", () => {
	const paths = [
		`${CALLER.path}?${CALLER.query}`,
		`${CALLER.path}?${CALLER.query}&log`,
		`${CALLER.path}?${CALLER.query}&throw`,
	];

	it("sends nothing about a caller and counts the same requests as with full", async () => {
		const visits = async (project: Project) => {
			const answers: Answer[] = [];
			for (const path of paths) {
				answers.push(await visit(project, path));
			}
			return answers;
		};
		const off = await visits("off");
		await recorded(paths.length);
		const offEntries = received;
		received = [];
		const full = await visits("caller");
		await recorded(paths.length);

		expect(off.map((answer) => answer.status)).toEqual(
			full.map((answer) => answer.status),
		);
		// The uncaught error of the third visit has no request id either way.
		expect(
			off.map((answer) => isRequestId(String(answer.headers["x-request-id"]))),
		).toEqual([true, true, false]);
		for (const answer of off) {
			expect(answer.headers["x-ploy-request-logs"]).toBe("off");
		}
		for (const answer of full) {
			expect(answer.headers).not.toHaveProperty("x-ploy-request-logs");
		}
		expectNothingAboutCallers(offEntries, off);
		expect(new Set(offEntries.map((entry) => entry.path))).toEqual(
			new Set(["/requests/count", "/logs/ingest"]),
		);

		const counted = offEntries.filter(
			(entry) => entry.path === "/requests/count",
		);
		const logged = at("/requests/ingest");
		const billed = (entry: Received) => ({
			organizationId: entry.body.organizationId,
			kind: entry.body.kind ?? entry.body.trigger ?? "request",
			// A row of a crashed request has no status. It costs the same.
			statusCode: entry.body.statusCode ?? 500,
			measuresCpuTime: typeof entry.body.cpuTime === "number",
		});
		expect(counted.map(billed)).toEqual(logged.map(billed));
		for (const entry of counted) {
			expect(entry.body.deploymentId).toBe(deploymentId("off"));
			expect(Date.parse(String(entry.body.hour)) % 3_600_000).toBe(0);
		}
		// Every line costs something, also the one about the uncaught error.
		const lines = (entries: Received[]) =>
			entries
				.filter((entry) => entry.path === "/logs/ingest")
				.flatMap(
					(entry) => (entry.body.event as { logs: { level: string }[] }).logs,
				)
				.map(({ level }) => level)
				.sort();
		expect(lines(offEntries)).toEqual(lines(received));
		expect(lines(offEntries)).toEqual(["error", "error", "error", "log"]);
		// The rows of "full" still have what the other project must not have.
		expect(logged[0].raw).toContain(CALLER.userAgent);
		expect(logged[0].raw).toContain("secret-query");
	});

	it("keeps the app's own log lines without a request or an exact time", async () => {
		const answer = await visit("off", paths[1]);
		await recorded(1);
		const lines = at("/logs/ingest");
		expect(lines).toHaveLength(1);
		expect(lines[0].raw).toContain("a line of the app");
		expectNothingAboutCallers(lines, [answer]);
		const { event } = lines[0].body as {
			event: { logs: { createdAt: string; timestamp: number }[] };
		};
		expect(event.logs[0].timestamp % 3_600_000).toBe(0);
		expect(Date.parse(event.logs[0].createdAt) % 3_600_000).toBe(0);
	});

	it("does not name itself or its caller to a project it calls at its public address", async () => {
		const answer = await visit("off", `${paths[0]}&public`);
		await recorded(2);

		expect(outbound).toHaveLength(1);
		for (const name of [
			"origin",
			"referer",
			"x-request-id",
			"x-trace-id",
			"x-real-ip",
			"traceparent",
		]) {
			expect(outbound[0]).not.toHaveProperty(name);
		}
		expect(
			Object.keys(outbound[0]).filter((name) => name.startsWith("x-ploy-")),
		).toEqual([]);

		const [row] = at("/requests/ingest");
		expect(row.body.deploymentId).toBe(deploymentId("full"));
		const sent = JSON.stringify(row.headers) + row.raw;
		for (const name of [
			"project-off",
			deploymentId("off"),
			"off.example.test",
			String(answer.headers["x-request-id"]),
			CALLER.trace,
			CLIENT_IP,
		]) {
			expect(row.body.origin ?? "").not.toContain(name);
			expect(row.body.traceId).not.toBe(name);
			expect(row.body.requestId).not.toBe(name);
			expect(sent).not.toContain(name);
		}
	});

	it("shows how a project with full is named when it calls the same way", async () => {
		await visit("caller", `${paths[0]}&public`);
		await recorded(2);
		expect(outbound[0]).toMatchObject({
			origin: "http://caller.example.test",
			"x-trace-id": CALLER.trace,
		});
	});

	it.each(["a new", "a used"])(
		"is not counted twice when %s connection breaks before the answer",
		async (connection) => {
			if (connection === "a used") {
				await visit("off");
				await recorded(1);
				received = [];
			}
			breakNextCount = true;
			await visit("off");
			await recorded(1);
			// Longer than the handler waits for an answer.
			await new Promise((done) => setTimeout(done, 6000));
			expect(at("/requests/count")).toHaveLength(1);
			expect(breakNextCount).toBe(false);
		},
	);

	it("counts why a request failed and nothing else about it", async () => {
		const failures = {
			"/?log": undefined,
			"/missing": undefined,
			// Something else failed, not the request.
			"/?output": undefined,
			"/?fail": "application_response",
			"/?throw": "application_exception",
			"/%E0%A4%A": "platform_runtime",
			// Breaks off after status 200 was sent, and with it the connection.
			"/?stream": "application_exception",
		};
		for (const [path, failure] of Object.entries(failures)) {
			received = [];
			// A client may see an answer that broke off as ended or as aborted.
			await visit("off", path).catch((error: unknown) => {
				expect([path, String(error)]).toEqual(["/?stream", "Error: aborted"]);
			});
			await recorded(1);
			const [{ body }] = at("/requests/count");
			expect([path, body.failure]).toEqual([path, failure]);
		}
	});

	it("counts both sides of a service binding call", async () => {
		await visit("off", `${paths[0]}&service`);
		await recorded(2);
		expect(at("/requests/count")).toHaveLength(1);
		expect(at("/requests/ingest")).toHaveLength(1);
		expect(at("/requests/ingest")[0].body.deploymentId).toBe(
			deploymentId("full"),
		);
	});
});

describe("our own services", () => {
	const CORRELATION = [
		"x-request-id",
		"x-trace-id",
		"traceparent",
		"x-ploy-attempt-id",
	];
	const paths = ["/?cache", "/_ploy/auth/session"];

	it("learn from a request with off that they must not record it", async () => {
		for (const path of paths) {
			await visit("off", path);
		}
		await recorded(paths.length);
		expect(services).toHaveLength(paths.length);
		for (const { path, headers } of services) {
			expect(headers["x-ploy-request-logs"], path).toBe("off");
			for (const name of CORRELATION) {
				expect(headers, path).not.toHaveProperty(name);
			}
		}
	});

	it("learn it too while the setting cannot be read", async () => {
		settings.off = { value: "full", outdated: true };
		await nextSetting();
		await visit("off", paths[0]);
		await recorded(1);
		expect(services[0].headers["x-ploy-request-logs"]).toBe("off");
		expect(services[0].headers).not.toHaveProperty("x-request-id");
		expect(services[0].headers).not.toHaveProperty("x-ploy-attempt-id");
	});

	it("still get the ids of a request with full", async () => {
		for (const path of paths) {
			await visit("caller", path);
		}
		await recorded(paths.length);
		expect(services).toHaveLength(paths.length);
		for (const { path, headers } of services) {
			expect(headers, path).not.toHaveProperty("x-ploy-request-logs");
			expect(headers["x-request-id"], path).toSatisfy(isRequestId);
			expect(headers, path).toHaveProperty("x-ploy-attempt-id");
		}
	});
});

describe("diagnostic events", () => {
	const paths = ["/", "/?throw", "/_ploy/auth/session"];

	it("are sent for full and never for off", async () => {
		for (const path of paths) {
			await visit("off", path);
		}
		await recorded(paths.length);
		expect(diagnostics).toEqual([]);

		for (const path of paths) {
			await visit("caller", path);
		}
		await recorded(2 * paths.length);
		expect(new Set(diagnostics.map((event) => event.kind))).toEqual(
			new Set([
				"scope",
				"application_exception",
				"dependency_failure",
				"platform_failure",
			]),
		);
	});

	it("are not sent while the setting cannot be read", async () => {
		resolverDown = true;
		await visit("caller", "/?never-read-before");
		await new Promise((done) => setTimeout(done, 500));
		expect(diagnostics).toEqual([]);
	});
});

describe("the output of the container", () => {
	/** What the runtime wrote since `start`, once it is quiet. */
	const since = async (start: number) => {
		await new Promise((done) => setTimeout(done, 700));
		return output.slice(start);
	};
	const paths = ["", "&log", "&throw", "&output", "&stream", "&cache"].map(
		(path) => `${CALLER.path}?${CALLER.query}${path}`,
	);

	it("names no request, project or caller with off", async () => {
		const start = output.length;
		for (const path of paths) {
			await visit("off", path).catch(() => undefined);
		}
		await visit("off", "/_ploy/auth/session");
		await visit("off", `/%E0%A4%A${CALLER.path}`);
		await visit("removed");
		const written = await since(start);
		expect(written).not.toMatch(/secret|project-|deployment-|example\.test/);
		expect(written).not.toContain(CLIENT_IP);
	});

	it("names nobody either while the setting cannot be read", async () => {
		resolverDown = true;
		await nextSetting();
		const start = output.length;
		await visit("off");
		const written = await since(start);
		expect(written).toContain("Serving stale deployment fallback");
		expect(written).not.toMatch(/secret|project-|deployment-|example\.test/);
	});

	it("does not have the lines of a worker that was loaded with full either", async () => {
		await visit("caller", paths[1]);
		resolverDown = true;
		await nextSetting();
		const start = output.length;
		for (const path of paths) {
			await visit("caller", path).catch(() => undefined);
		}
		const written = await since(start);
		expect(written).toContain("Serving stale deployment fallback");
		expect(written).not.toMatch(/secret|project-|deployment-|example\.test/);
		expect(written).not.toContain("a line of the app");
	});

	it("changes nothing in what an app has stored of its lines", async () => {
		const stored = async (project: Project) => {
			received = [];
			await visit(project, "/?output").catch(() => undefined);
			await recorded(1);
			return at("/logs/ingest")
				.flatMap(
					(entry) =>
						(entry.body.event as { logs: { message: unknown[] }[] }).logs,
				)
				.map((log) =>
					JSON.stringify(log.message).replaceAll(
						/(project|deployment)-\w+/g,
						"$1",
					),
				);
		};
		const off = await stored("off");
		expect(off.length).toBeGreaterThan(10);
		expect(off).toEqual(await stored("caller"));
	});

	it("still has the lines of an app with full", async () => {
		const start = output.length;
		await visit("caller", paths[1]);
		expect(await since(start)).toContain("a line of the app");
	});
});

describe("a host of a project with off that serves nothing", () => {
	it("is kept out of the records at the edge", async () => {
		const answer = await visit("removed");
		expect(answer.status).toBe(404);
		expect(answer.headers["x-ploy-request-logs"]).toBe("off");
		expect((await visit("nobody")).headers).not.toHaveProperty(
			"x-ploy-request-logs",
		);
	});
});

describe("a setting that cannot be read", () => {
	it("asks with the host only and then does what the setting says", async () => {
		settings.off = { value: "full", outdated: true };
		settings.caller = { value: "full", outdated: true };
		await nextSetting();

		await visit("caller");
		await recorded(1);
		expect(at("/requests/ingest")).toHaveLength(1);
		received = [];

		const answers = [await visit("off")];
		settings.off.value = "off";
		expect(answers[0].headers["x-ploy-request-logs"]).toBe("off");
		await recorded(1);
		expect(at("/requests/count")).toHaveLength(1);
		expectNothingAboutCallers(received, answers);
	});

	it("keeps off while the internal API does not answer", async () => {
		await visit("off");
		await recorded(1);
		await nextSetting();
		resolverDown = true;
		const answer = await visit("off");
		expect(answer.status).toBe(200);
		expect(answer.headers["x-ploy-request-logs"]).toBe("off");
		await recorded(2);
		expect(at("/requests/count")).toHaveLength(2);
		expectNothingAboutCallers(received, [answer]);
	});

	it("keeps a failed request of an unknown project out of the records", async () => {
		resolverDown = true;
		const answer = await visit("caller", "/%E0%A4%A?never-read");
		expect(answer.status).toBe(500);
		expect(answer.headers["x-ploy-request-logs"]).toBe("off");
	});
});

describe("a malformed path", () => {
	it("is not recorded with off", async () => {
		const answer = await visit("off", `/%E0%A4%A${CALLER.path}`);
		expect(answer.status).toBe(500);
		expect(answer.headers["x-ploy-request-logs"]).toBe("off");
		await recorded(1);
		expect(at("/requests/count")).toHaveLength(1);
		expectNothingAboutCallers(received, [answer]);
	});
});

describe("a worker that logs a marker of the handler", () => {
	it("records nothing under another project", async () => {
		await visit("caller", "/?forge");
		await recorded(1);
		expect(received.map((entry) => entry.body.deploymentId)).not.toContain(
			"deployment-victim",
		);
		// What the worker logged is still its own line.
		expect(at("/logs/ingest")).toHaveLength(1);
		expect(at("/logs/ingest")[0].body.projectId).toBe("project-caller");
	});
});
