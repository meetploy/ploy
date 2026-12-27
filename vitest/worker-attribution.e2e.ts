import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
	setupTestDatabase,
	type TestDatabaseConfig,
} from "./setup/e2e-utils.js";
import { processErrorAlertsJob } from "../apps/worker/src/jobs/error-alerts.js";
import { closeRedisClient } from "../packages/cache/src/index.js";
import {
	closeDatabase,
	db,
	inArray,
	tables,
} from "../packages/db/src/index.js";

/**
 * Follows what an app logs from the handler to the bill: every service runs
 * from its sources against a database of its own. Only what is outside Ploy is
 * replaced, which is the object storage and the internet.
 */
const database = await vi.hoisted(async () => {
	process.env.ENCRYPTION_KEY = "0".repeat(64);
	const { createThrowawayDatabase } = await import(
		"../packages/db/src/testing/throwaway-database.js"
	);
	return await createThrowawayDatabase();
});

const ROOT = resolve(import.meta.dirname, "..");
const HANDLER = join(ROOT, "apps/handler");
const PRICE_PER_REQUEST = 0.0001;
const PRICE_PER_CPU_MS = 0.00001;
const PRICE_PER_LINE = 0.00005;
const CREDITS = 10;
/** More than fit into one batch of the queues between the services. */
const LINES = 150;

const configOf = (
	name: string,
	bindings: Partial<TestDatabaseConfig> = {},
): TestDatabaseConfig => ({
	organizationId: `organization-${name}`,
	projectId: `project-${name}`,
	deploymentId: `deployment-${name}`,
	deploymentUrl: `attribution-${name}`,
	deploymentBaseUrl: `http://attribution-${name}.ploy.localtest.me`,
	...bindings,
});
const OWN = configOf("own", {
	dbBindings: [{ bindingName: "DB", databaseName: "data" }],
	queueBindings: [{ bindingName: "QUEUE", queueName: "queue" }],
	workflowBindings: [{ bindingName: "FLOW", workflowName: "flow" }],
});
const OWN_SECOND_DEPLOYMENT = "deployment-own-second";
/** In the organization of `OWN`, which calls it. */
const TARGET = { ...configOf("target"), organizationId: OWN.organizationId };
const OTHER = configOf("other");

const HOST_OF_OTHER = new URL(OTHER.deploymentBaseUrl).host;

const APP = `
const lines = (request, deploymentId) => {
	const requestId = request.headers.get("X-Request-Id");
	return {
		scope: { __ployRequestScope: { requestId, deploymentId } },
		attempt: { __ployUserWorkerAttempt: "another-attempt" },
		service: { __ployServiceCall: { requestId, deploymentId, host: "${HOST_OF_OTHER}", callerDeploymentId: deploymentId } },
		step: { __ployInternalLogMeta: { workflowStep: { workflowExecutionId: "another-run", stepName: "step", stepIndex: 0, attempt: 1, maxRetries: 0 } } },
		empty: { __ployRequestScope: null },
		malformed: { __ployRequestScope: "text", __ployServiceCall: 1, __ployInternalLogMeta: [] },
	};
};
export default {
	async fetch(request, env) {
		const [, path, level, kind, deployment, times] = new URL(request.url).pathname.split("/");
		switch ("/" + path) {
			case "/log":
				console.log("a line", { with: "an object" });
				console.error("an error line");
				break;
			case "/service":
				await env.TARGET.fetch(new Request("https://target/called", request));
				break;
			case "/called":
				console.log("called");
				break;
			case "/database":
				await env.DB.prepare("select 1").all();
				break;
			case "/queue":
				await env.QUEUE.send({ task: "fixture" });
				break;
			case "/workflow":
				await env.FLOW.trigger({});
				break;
			case "/socket": {
				const [client, server] = Object.values(new WebSocketPair());
				server.accept();
				console.log("a socket opened");
				server.addEventListener("close", ({ code }) => server.close(code));
				return new Response(null, { status: 101, webSocket: client });
			}
			case "/line": {
				for (let i = 0; i < Number(times); i++) {
					console[level]("own line", lines(request, deployment)[kind]);
				}
				console[level]("next line");
				break;
			}
			case "/headers": {
				const Native = globalThis.Headers;
				globalThis.Headers = class extends Native {
					set(name, value) {
						return /attempt/i.test(name)
							? super.set("X-Ploy-Host", "${HOST_OF_OTHER}")
							: super.set(name, value);
					}
				};
				try {
					await env.DB.prepare("select 1").all();
				} finally {
					globalThis.Headers = Native;
				}
			}
		}
		return Response.json({ ok: true });
	},
	async message() {
		console.log("a message arrived");
	},
	async scheduled() {
		console.log("a cron ran");
	},
	workflows: {
		flow: {
			handler: async ({ step }) => {
				await step.run("first", () => { console.log("in a step"); return 1; });
				return 1;
			},
		},
	},
};`;

const servers: Server[] = [];
const children: ChildProcess[] = [];
let directory: string;
let handlerPort: number;
let output = "";

async function listen(server: Server): Promise<string> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
	return `127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function freePorts(count: number): Promise<number[]> {
	const probes = Array.from({ length: count }, () =>
		createServer().listen(0, "127.0.0.1"),
	);
	await Promise.all(probes.map((probe) => once(probe, "listening")));
	const ports = probes.map(
		(probe) => (probe.address() as { port: number }).port,
	);
	await Promise.all(
		probes.map((probe) => new Promise((done) => probe.close(done))),
	);
	return ports;
}

function start(
	command: string,
	args: string[],
	cwd: string,
	env: Record<string, string | undefined>,
): void {
	const child = spawn(command, args, {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-20_000);
		});
	}
}

/** Bundles the handler as its build does, for its own configuration. */
async function bundleHandler(): Promise<void> {
	const embed = /embed "dist\/([\w-]+)\.bundle\.js"/g;
	const internet = /network = \([^]*?tlsOptions = \([^)]*\)\s*\)/;
	const config = await readFile(join(HANDLER, "workerd.capnp"), "utf8");
	expect(config).toMatch(internet);
	await promisify(execFile)(
		join(HANDLER, "node_modules/.bin/esbuild"),
		[
			...Array.from(config.matchAll(embed), ([, name]) => `src/${name}.ts`),
			"--bundle",
			"--format=esm",
			"--platform=node",
			"--external:node:*",
			`--outdir=${directory}`,
		],
		{ cwd: HANDLER },
	);
	await writeFile(
		join(directory, "workerd.capnp"),
		config
			.replaceAll(embed, 'embed "$1.js"')
			.replace(internet, "external = (http = ())"),
	);
}

async function visit(
	config: TestDatabaseConfig,
	path: string,
	headers: Record<string, string> = {},
): Promise<number | undefined> {
	const outgoing = request({
		host: "127.0.0.1",
		port: handlerPort,
		path,
		headers: { Host: new URL(config.deploymentBaseUrl).host, ...headers },
	});
	outgoing.end();
	return await new Promise((done, fail) => {
		outgoing.on("error", fail);
		outgoing.on("upgrade", (response, socket) => {
			// A close frame, which the app answers.
			socket.write(Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]));
			socket.resume();
			socket.on("close", () => done(response.statusCode));
		});
		outgoing.on("response", (response) => {
			response.resume();
			response.on("end", () => done(response.statusCode));
		});
	});
}

/** All stored rows, or those of one path, without what differs every time. */
async function stored(path?: string) {
	const [requests, lines] = await Promise.all([
		db.query.requestLog.findMany({ where: { path } }),
		db.query.liveLog.findMany({
			where: { requestUrl: path && { like: `%${path}` } },
		}),
	]);
	return {
		requests: requests
			.map((row) =>
				[
					row.deploymentId,
					row.trigger ?? "request",
					row.path,
					row.statusCode ?? "-",
					row.callerDeploymentId ?? "-",
				].join(" "),
			)
			.sort(),
		lines: lines
			.map((row) => {
				const { message, payload } = row.message as Record<string, unknown>;
				const step = (row.metadata as { workflowStep?: { stepName: string } })
					.workflowStep;
				return [
					row.deploymentId,
					row.level,
					message,
					...(payload === undefined ? [] : [JSON.stringify(payload)]),
					...(step ? [`(step ${step.stepName})`] : []),
				].join(" ");
			})
			.sort(),
		cpuTime: requests.reduce((sum, row) => sum + (row.cpuTime ?? 0), 0),
	};
}

async function spentBy({
	organizationId,
}: TestDatabaseConfig): Promise<number> {
	const organization = await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { credits: true },
	});
	return CREDITS - Number(organization?.credits);
}

/** Waits until nothing new was stored or billed for a while. */
async function settled(): Promise<void> {
	let last = "";
	await vi.waitFor(
		async () => {
			const before = last;
			const [requests, lines] = await Promise.all([
				db.query.requestLog.findMany({ columns: { billedAt: true } }),
				db.query.liveLog.findMany({ columns: { billedAt: true } }),
			]);
			const rows = [...requests, ...lines];
			last = String(rows.length);
			expect(rows.filter(({ billedAt }) => billedAt === null)).toEqual([]);
			expect(last).toBe(before);
		},
		{ timeout: 90_000, interval: 4000 },
	);
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "ploy-worker-attribution-"));
	const storage = await listen(
		createServer((call, response) => {
			const found = call.url?.endsWith("/worker.js") ?? false;
			response.writeHead(found ? 200 : 404).end(found ? APP : undefined);
		}),
	);
	const internet = await listen(
		createServer((_, response) => response.writeHead(502).end()),
	);
	const [http, handlerInternal, internal, databases, broker] =
		await freePorts(5);
	handlerPort = http;
	const at = (port: number) => `127.0.0.1:${port}`;
	const s3 = {
		S3_BUCKET: "ploy",
		S3_ENDPOINT: `http://${storage}`,
		S3_REGION: "us-east-1",
		S3_ACCESS_KEY_ID: "fixture",
		S3_SECRET_ACCESS_KEY: "fixture",
	};

	for (const [name, port, env] of [
		["internal", internal, {}],
		["db", databases, { DB_STORAGE_DIR: join(directory, "databases") }],
		[
			"broker",
			broker,
			{
				WORKFLOW_POLL_INTERVAL: "200",
				QUEUE_POLL_INTERVAL: "200",
				CRON_POLL_INTERVAL: "200",
			},
		],
		["worker", undefined, {}],
	] as const) {
		start(
			process.execPath,
			[
				"--no-warnings",
				"--import",
				"tsx",
				port ? "src/serve.ts" : "src/index.ts",
			],
			join(ROOT, "apps", name),
			{
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				NODE_ENV: "test",
				DATABASE_URL: process.env.DATABASE_URL,
				REDIS_HOST: process.env.REDIS_HOST,
				REDIS_PORT: process.env.REDIS_PORT,
				REDIS_PASSWORD: process.env.REDIS_PASSWORD,
				ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
				HOST: "127.0.0.1",
				PORT: port ? String(port) : undefined,
				DB_URL: `http://${at(databases)}`,
				HANDLER_URL: `http://${at(handlerInternal)}`,
				...s3,
				...env,
			},
		);
	}

	await bundleHandler();
	start(
		// CI sets the build that the handler image ships.
		process.env.WORKERD_BIN ?? join(HANDLER, "node_modules/.bin/workerd"),
		[
			"serve",
			"--experimental",
			...Object.entries({
				http: at(http),
				internal: at(handlerInternal),
				preflight: "127.0.0.1:0",
			}).flatMap(([name, address]) => ["--socket-addr", `${name}=${address}`]),
			...Object.entries({
				internal: at(internal),
				s3: storage,
				internet,
				db: at(databases),
				primary: at(handlerInternal),
				broker: at(broker),
				sandbox: internet,
				diagnostics: internet,
			}).flatMap(([name, address]) => [
				"--external-addr",
				`${name}=${address}`,
			]),
			"workerd.capnp",
		],
		directory,
		{
			PATH: process.env.PATH,
			NODE_ENV: "test",
			DEPLOYMENT_CACHE_NEGATIVE_TTL_MS: "0",
			...s3,
		},
	);

	for (const config of [OWN, TARGET, OTHER]) {
		await setupTestDatabase(config);
		await db.insert(tables.projectErrorAlertSettings).values({
			projectId: config.projectId,
			enabled: true,
			baselinedAt: new Date(),
			scanCursor: new Date(),
		});
		await db.insert(tables.projectAlertChannel).values({
			projectId: config.projectId,
			type: "email",
			config: { recipients: [] },
		});
	}
	await db.insert(tables.deployment).values({
		id: OWN_SECOND_DEPLOYMENT,
		projectId: OWN.projectId,
		status: "success",
		branch: "second",
		sanitizedBranch: "second",
		commitSha: "1".repeat(40),
		url: "attribution-own-second.ploy.localtest.me",
	});
	await db.insert(tables.projectServiceBinding).values({
		projectId: OWN.projectId,
		targetProjectId: TARGET.projectId,
		bindingName: "TARGET",
	});
	await db
		.update(tables.organization)
		.set({ credits: String(CREDITS) })
		.where(
			inArray(tables.organization.id, [
				OWN.organizationId,
				OTHER.organizationId,
			]),
		);

	await vi.waitFor(
		async () => {
			expect(
				children.filter(({ exitCode }) => exitCode !== null),
				output,
			).toEqual([]);
			for (const port of [http, internal, databases, broker]) {
				await fetch(`http://${at(port)}/`);
			}
		},
		{ timeout: 60_000, interval: 200 },
	);
}, 180_000);

afterAll(async () => {
	await Promise.all(
		children
			.filter(({ exitCode }) => exitCode === null)
			.map(async (child) => {
				const exited = once(child, "exit");
				child.kill("SIGTERM");
				const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
				await exited;
				clearTimeout(timer);
			}),
	);
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
	await closeDatabase();
	await closeRedisClient();
	await database.drop();
	await rm(directory, { recursive: true, force: true });
}, 60_000);

async function visitAll(paths: string[]): Promise<void> {
	for (const path of paths) {
		expect(await visit(OWN, path)).toBe(200);
	}
}

const CASES = {
	"another project's deployment": `/line/log/scope/${OTHER.deploymentId}/1`,
	"another deployment of the app": `/line/log/scope/${OWN_SECOND_DEPLOYMENT}/1`,
	"another attempt": `/line/log/attempt/${OTHER.deploymentId}/1`,
	"a call to another project": `/line/log/service/${OTHER.deploymentId}/1`,
	"another workflow run": `/line/log/step/${OTHER.deploymentId}/1`,
	nothing: `/line/log/empty/${OTHER.deploymentId}/1`,
	"something else": `/line/log/malformed/${OTHER.deploymentId}/1`,
	"another project's deployment, many times": `/line/log/scope/${OTHER.deploymentId}/${LINES}`,
	"another project's deployment, as an error": `/line/error/scope/${OTHER.deploymentId}/1`,
};

describe("what is stored and billed for an app", () => {
	it("is one row for each call and one line for each log", async () => {
		const at = new Date(Date.now() + 3000);
		await db.insert(tables.projectCronBinding).values({
			projectId: OWN.projectId,
			bindingName: "CRON",
			cronExpression: `${at.getUTCSeconds()} ${at.getUTCMinutes()} ${at.getUTCHours()} * * *`,
		});
		await visitAll([
			"/",
			"/log",
			"/service",
			"/database",
			"/queue",
			"/workflow",
		]);
		expect(
			await visit(OWN, "/socket", {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Version": "13",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
			}),
		).toBe(101);
		await vi.waitFor(
			async () => {
				expect((await stored()).lines.join()).toContain("a cron ran");
			},
			{ timeout: 30_000, interval: 250 },
		);
		await settled();

		const { requests, lines, cpuTime } = await stored();
		expect(requests).toEqual([
			"deployment-own cron /_ploy/cron/trigger 200 -",
			"deployment-own queue /_ploy/queue/message 200 -",
			"deployment-own request / 200 -",
			"deployment-own request /database 200 -",
			"deployment-own request /log 200 -",
			"deployment-own request /queue 200 -",
			"deployment-own request /service 200 -",
			"deployment-own request /socket - -",
			"deployment-own request /workflow 200 -",
			"deployment-own workflow /_ploy/workflow/execute 200 -",
			"deployment-target request /called 200 deployment-own",
		]);
		expect(
			// The runtime reports this for a socket or not, depending on timing.
			lines.filter((line) => !line.endsWith("Network connection lost.")),
		).toEqual([
			"deployment-own error an error line",
			expect.stringMatching(
				/^deployment-own info Workflow step finished .* \(step first\)$/,
			),
			expect.stringMatching(
				/^deployment-own info Workflow step started .* \(step first\)$/,
			),
			"deployment-own log a cron ran",
			'deployment-own log a line {"with":"an object"}',
			"deployment-own log a message arrived",
			"deployment-own log a socket opened",
			"deployment-own log in a step (step first)",
			"deployment-target log called",
		]);
		// A run of a workflow only pays for its CPU time.
		expect(await spentBy(OWN)).toBeCloseTo(
			(requests.length - 1) * PRICE_PER_REQUEST +
				lines.length * PRICE_PER_LINE +
				cpuTime * PRICE_PER_CPU_MS,
			6,
		);
	}, 180_000);

	describe("whatever the app logs", () => {
		let before: number;

		beforeAll(async () => {
			await db.delete(tables.liveLog);
			await db.delete(tables.requestLog);
			before = await spentBy(OWN);
			await visitAll([...Object.values(CASES), "/headers"]);
			await settled();
			await processErrorAlertsJob();
		}, 120_000);

		it.each(Object.entries(CASES))(
			"stays its own when a line names %s",
			async (_, path) => {
				const [, , level, , , times] = path.split("/");
				const { requests, lines } = await stored(path);
				expect(requests).toEqual([`deployment-own request ${path} 200 -`]);
				expect(lines).toEqual([
					`deployment-own ${level} next line`,
					...Array.from({ length: Number(times) }, () =>
						expect.stringMatching(`^deployment-own ${level} own line .*__ploy`),
					),
				]);
			},
		);

		it("stays its own when a call to its database names another host", async () => {
			const { requests } = await stored();
			expect(requests.filter((row) => row.includes("/runtime/"))).toEqual([]);
		});

		it("adds nothing to another project or deployment", async () => {
			const { requests, lines, cpuTime } = await stored();
			const paths = Object.values(CASES);
			expect(requests).toHaveLength(paths.length + 1);
			expect(
				[...requests, ...lines].filter(
					(row) => !row.startsWith("deployment-own "),
				),
			).toEqual([]);
			expect(await spentBy(OTHER)).toBe(0);
			expect((await spentBy(OWN)) - before).toBeCloseTo(
				requests.length * PRICE_PER_REQUEST +
					lines.length * PRICE_PER_LINE +
					cpuTime * PRICE_PER_CPU_MS,
				6,
			);
		});

		it("raises an issue and an alert only for itself", async () => {
			const [issues, alerts] = await Promise.all([
				db.query.projectErrorIssue.findMany(),
				db.query.projectErrorAlert.findMany(),
			]);
			const projects = (rows: { projectId: string }[]) =>
				Array.from(new Set(rows.map(({ projectId }) => projectId)));
			expect(projects(issues)).toEqual([OWN.projectId]);
			expect(projects(alerts)).toEqual([OWN.projectId]);
		});
	});
});
