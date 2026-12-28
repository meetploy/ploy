import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	freePorts,
	startHandler,
} from "../../apps/handler/src/handler-process.test-helpers.js";

const ROOT = resolve(import.meta.dirname, "../..");
export const SERVICES = [
	"handler",
	"internal",
	"db",
	"broker",
	"worker",
] as const;
export type ServiceName = (typeof SERVICES)[number];

/** The header the edge names the visitor in. */
export const CLIENT_IP_HEADER = "X-Ploy-Client-IP";

async function listen(server: Server): Promise<string> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return `127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** Object storage that has the same worker for every deployment. */
function storageWith(worker: string): Server {
	const files = new Map<string, Buffer>();
	return createServer((call, response) => {
		void (async () => {
			const path = new URL(call.url ?? "/", "http://storage").pathname;
			if (call.method === "PUT") {
				const chunks: Buffer[] = [];
				for await (const chunk of call) {
					chunks.push(chunk as Buffer);
				}
				files.set(path, Buffer.concat(chunks));
				response.setHeader("ETag", '"fixture"');
				response.end();
				return;
			}
			const file = path.endsWith("/worker.js") ? worker : files.get(path);
			response.writeHead(file === undefined ? 404 : 200);
			response.end(file);
		})();
	});
}

const AI_ANSWER = {
	id: "completion-fixture",
	object: "chat.completion",
	created: 1,
	model: "fixture",
	choices: [
		{
			index: 0,
			finish_reason: "stop",
			message: { role: "assistant", content: "OK" },
		},
	],
	usage: {
		prompt_tokens: 10,
		completion_tokens: 5,
		total_tokens: 15,
		cost: 0.001,
	},
};

/** Stands in for the AI gateway, which is outside Ploy. */
const aiGateway = () =>
	createServer((call, response) => {
		call.resume();
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify(AI_ANSWER));
	});

/**
 * Runs every service a request of a visitor passes through, from their
 * sources, against the database in DATABASE_URL and the Redis of the tests.
 * Only what is outside Ploy is replaced: object storage, the AI gateway and
 * the internet.
 */
export async function startStack(options: {
	worker: string;
	cpuLimitMs: number;
}) {
	const directory = await mkdtemp(join(tmpdir(), "ploy-request-logs-"));
	const servers = {
		storage: storageWith(options.worker),
		ai: aiGateway(),
		internet: createServer((_, response) => response.writeHead(502).end()),
	};
	const [storage, ai, internet] = await Promise.all(
		[servers.storage, servers.ai, servers.internet].map(listen),
	);
	const [internal, db, broker, handlerInternal, diagnostics] =
		await freePorts(5);
	const at = (port: number) => `127.0.0.1:${port}`;

	const s3 = {
		S3_BUCKET: "ploy",
		S3_ENDPOINT: `http://${storage}`,
		S3_REGION: "us-east-1",
		S3_ACCESS_KEY_ID: "fixture",
		S3_SECRET_ACCESS_KEY: "fixture",
	};
	const shared = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		NODE_ENV: "test",
		DATABASE_URL: process.env.DATABASE_URL,
		REDIS_HOST: process.env.REDIS_HOST,
		REDIS_PORT: process.env.REDIS_PORT,
		REDIS_PASSWORD: process.env.REDIS_PASSWORD,
		HOST: "127.0.0.1",
		ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
		PLOY_AI_TOKEN_SECRET: "request-logs-fixture-secret",
		PLOY_DIAGNOSTICS_ENABLED: "true",
		DB_URL: `http://${at(db)}`,
		HANDLER_URL: `http://${at(handlerInternal)}`,
		// As in production: one JSON object per line.
		LOG_PRETTY: "false",
		...s3,
	};
	const environments: Record<
		Exclude<ServiceName, "handler">,
		Record<string, string>
	> = {
		internal: {
			PORT: String(internal),
			LLM_GATEWAY_BASE_URL: `http://${ai}`,
			LLM_GATEWAY_API_KEY: "fixture",
			WORKER_CPU_LIMIT_MS_PRO: String(options.cpuLimitMs),
		},
		db: {
			PORT: String(db),
			DB_STORAGE_DIR: join(directory, "databases"),
			QUERY_INSIGHTS_SAMPLE_RATE: "1",
			QUERY_PLAN_SAMPLE_RATE: "1",
		},
		broker: {
			PORT: String(broker),
			WORKFLOW_POLL_INTERVAL: "200",
			QUEUE_POLL_INTERVAL: "200",
			TIMER_POLL_INTERVAL: "200",
			CRON_POLL_INTERVAL: "200",
		},
		worker: { PLOY_DIAGNOSTICS_LISTEN_PORT: String(diagnostics) },
	};

	const output = new Map<ServiceName, string>();
	const children = new Map<ServiceName, ChildProcess>();
	for (const [name, env] of Object.entries(environments) as [
		keyof typeof environments,
		Record<string, string>,
	][]) {
		const child = spawn(
			process.execPath,
			[
				"--no-warnings",
				"--import",
				"tsx",
				name === "worker" ? "src/index.ts" : "src/serve.ts",
			],
			{
				cwd: join(ROOT, "apps", name),
				env: { ...shared, ...env },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		children.set(name, child);
		output.set(name, "");
		for (const stream of [child.stdout, child.stderr]) {
			stream.on("data", (chunk: Buffer) => {
				output.set(name, output.get(name) + chunk.toString());
			});
		}
	}

	const handler = await startHandler({
		internalPort: handlerInternal,
		addresses: {
			internal: at(internal),
			s3: storage,
			internet,
			db: at(db),
			broker: at(broker),
			diagnostics: at(diagnostics),
		},
		env: {
			...s3,
			NODE_ENV: "test",
			PLOY_CLIENT_IP_HEADER: CLIENT_IP_HEADER,
			PLOY_DIAGNOSTICS_ENABLED: "true",
			PLOY_AI_TOKEN_SECRET: shared.PLOY_AI_TOKEN_SECRET,
			DEPLOYMENT_CACHE_TTL_MS: "1000",
			DEPLOYMENT_CACHE_NEGATIVE_TTL_MS: "0",
		},
	});

	const outputOf = (name: ServiceName) =>
		name === "handler" ? handler.output() : (output.get(name) ?? "");
	// The worker listens for diagnostics. The handler logs each one that it cannot
	// send, and lines cost money.
	for (const port of [internal, db, broker, diagnostics, handler.port]) {
		const deadline = Date.now() + 60_000;
		while (
			!(await fetch(`http://${at(port)}/`).then(
				() => true,
				() => false,
			))
		) {
			const stopped = [...children].find(
				([, { exitCode }]) => exitCode !== null,
			);
			if (stopped || Date.now() > deadline) {
				throw new Error(
					`Services did not start: ${SERVICES.map((name) => `[${name}] ${outputOf(name)}`).join("\n")}`,
				);
			}
			await new Promise((done) => setTimeout(done, 100));
		}
	}

	return {
		handlerPort: handler.port,
		dbUrl: shared.DB_URL,
		output: outputOf,
		/** The ids of all databases the database service holds. */
		databases: () => readdir(join(directory, "databases", "databases")),
		async stop() {
			await handler.stop();
			await Promise.all(
				[...children.values()]
					.filter(({ exitCode }) => exitCode === null)
					.map(async (child) => {
						const exited = once(child, "exit");
						child.kill("SIGTERM");
						const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
						await exited;
						clearTimeout(timer);
					}),
			);
			for (const server of Object.values(servers)) {
				server.closeAllConnections();
				server.close();
			}
			await rm(directory, { recursive: true, force: true });
		},
	};
}

export type Stack = Awaited<ReturnType<typeof startStack>>;
