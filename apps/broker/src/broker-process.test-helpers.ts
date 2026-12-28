// Runs real broker processes against the test database, with stand-ins for the
// services a broker calls: the handler, the database service and object storage.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	Agent,
	createServer,
	type IncomingMessage,
	request,
	type Server,
} from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { fileURLToPath } from "node:url";

import { db, eq, inArray, OrganizationPlan, tables } from "@meetploy/db";

export async function wait(ms: number): Promise<void> {
	await new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

export interface HandlerCall {
	kind: "cron" | "queue" | "timer" | "workflow";
	/** Execution, message, timer entry or workflow execution id. */
	id: string;
	/** Cron binding or timer name, where the call carries one. */
	name: string;
	/** What identifies a workflow dispatch. */
	dispatch: string;
	startedAt: number;
	endedAt?: number;
}

/** An answer that closes the connection instead. */
export const CUT_OFF = -1;

const HANDLER_ROUTES: Record<
	string,
	{ kind: HandlerCall["kind"]; idHeader: string; nameHeader?: string }
> = {
	"/_ploy/cron/trigger": {
		kind: "cron",
		idHeader: "x-ploy-cron-execution-id",
		nameHeader: "x-ploy-cron-name",
	},
	"/_ploy/queue/message": { kind: "queue", idHeader: "x-ploy-queue-message" },
	"/_ploy/timer/fire": {
		kind: "timer",
		idHeader: "x-ploy-timer-id",
		nameHeader: "x-ploy-timer-name",
	},
	"/_ploy/workflow/execute": {
		kind: "workflow",
		idHeader: "x-ploy-workflow-execute",
	},
};

async function readBody(message: IncomingMessage): Promise<string> {
	let body = "";
	for await (const chunk of message) {
		body += String(chunk);
	}
	return body;
}

async function listen(server: Server): Promise<string> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

/**
 * Stand-ins for the handler, the database service and object storage. A broker
 * also claims rows that other specs left in the database, so only the calls for
 * `deploymentHost` are recorded.
 */
export async function startServices(deploymentHost: string) {
	const calls: HandlerCall[] = [];
	const services = {
		calls,
		/** Answers the handler's calls; a returned number is an HTTP status. */
		respond: async (
			_call: HandlerCall,
		): Promise<object | number | Response> => ({
			success: true,
		}),
		dbDelayMs: 0,
		/** Answers the statements a broker sends to the database service. */
		query: (_query: string, _params: string[]): unknown[] => [],
		url: "",
		close() {
			server.closeAllConnections();
			server.close();
		},
	};
	const server = createServer((incoming, outgoing) => {
		void (async () => {
			const body = await readBody(incoming);
			const route = HANDLER_ROUTES[incoming.url ?? ""];
			if (!route) {
				if (incoming.url === "/") {
					await wait(services.dbDelayMs);
					const { query, params } = JSON.parse(body) as {
						query: string;
						params?: string[];
					};
					const results = services.query(query, params ?? []);
					outgoing.setHeader("Content-Type", "application/json");
					outgoing.end(JSON.stringify({ results, success: true, meta: {} }));
					return;
				}
				outgoing.end();
				return;
			}
			if (incoming.headers["x-ploy-host"] !== deploymentHost) {
				outgoing.end(JSON.stringify({ success: true }));
				return;
			}
			const call: HandlerCall = {
				kind: route.kind,
				id: String(incoming.headers[route.idHeader]),
				name: String(incoming.headers[route.nameHeader ?? ""] ?? ""),
				dispatch: String(incoming.headers["x-ploy-workflow-dispatch"] ?? ""),
				startedAt: Date.now(),
			};
			calls.push(call);
			const answer = await services.respond(call);
			call.endedAt ??= Date.now();
			if (answer === CUT_OFF) {
				incoming.socket.destroy();
				return;
			}
			if (answer instanceof Response) {
				outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
				outgoing.end(await answer.text());
				return;
			}
			outgoing.statusCode = typeof answer === "number" ? answer : 200;
			outgoing.setHeader("Content-Type", "application/json");
			outgoing.end(typeof answer === "number" ? body : JSON.stringify(answer));
		})();
	});
	services.url = await listen(server);
	return services;
}

export type Services = Awaited<ReturnType<typeof startServices>>;

export async function freePort(): Promise<number> {
	const server = createTcpServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	server.close();
	await once(server, "close");
	return port;
}

export interface BrokerExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	/** Time from the first signal sent to the exit. */
	durationMs: number;
}

export interface Broker {
	url: string;
	port: number;
	output: () => string;
	kill: (signal?: NodeJS.Signals) => void;
	exited: Promise<BrokerExit>;
}

const running = new Set<ChildProcess>();

/** Starts apps/broker/src/serve.ts as its own process. */
export async function startBroker(
	services: Services,
	env: Record<string, string> = {},
): Promise<Broker> {
	const port = await freePort();
	const child = spawn(
		process.execPath,
		["--no-warnings", "--import", "tsx", "src/serve.ts"],
		{
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			env: {
				PATH: process.env.PATH,
				DATABASE_URL: process.env.DATABASE_URL,
				REDIS_HOST: process.env.REDIS_HOST,
				REDIS_PORT: process.env.REDIS_PORT,
				REDIS_PASSWORD: process.env.REDIS_PASSWORD,
				NEXTJS_CACHE_REDIS_DB: "14",
				WORKFLOW_POLL_INTERVAL: "200",
				QUEUE_POLL_INTERVAL: "200",
				TIMER_POLL_INTERVAL: "200",
				CRON_POLL_INTERVAL: "200",
				PORT: String(port),
				HOST: "127.0.0.1",
				HANDLER_URL: services.url,
				DB_URL: services.url,
				S3_ENDPOINT: services.url,
				S3_BUCKET: "test",
				S3_REGION: "auto",
				S3_ACCESS_KEY_ID: "test",
				S3_SECRET_ACCESS_KEY: "test",
				// Formatted output keeps the process alive after its last line.
				LOG_PRETTY: "false",
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	running.add(child);
	let output = "";
	child.stdout.on("data", (chunk) => (output += String(chunk)));
	child.stderr.on("data", (chunk) => (output += String(chunk)));

	let signalledAt = 0;
	const exited = once(child, "exit").then(([code, signal]): BrokerExit => {
		running.delete(child);
		return {
			code: code as number | null,
			signal: signal as NodeJS.Signals | null,
			durationMs: Date.now() - signalledAt,
		};
	});
	const url = `http://127.0.0.1:${String(port)}`;
	for (;;) {
		if (child.exitCode !== null) {
			throw new Error(`Broker exited while starting: ${output}`);
		}
		const up = await fetch(url).then(
			(response) => response.ok,
			() => false,
		);
		if (up) {
			break;
		}
		await wait(50);
	}
	return {
		url,
		port,
		output: () => output,
		kill(signal = "SIGTERM") {
			signalledAt ||= Date.now();
			child.kill(signal);
		},
		exited,
	};
}

export async function killBrokers(): Promise<void> {
	await Promise.all(
		[...running].map(async (child) => {
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
		}),
	);
}

export interface Answer {
	status: number;
	connection: string | undefined;
	body: string;
}

/** One HTTP call; `agent` decides whether its connection is reused. */
export async function call(
	url: string,
	body?: object,
	agent = new Agent({ keepAlive: false }),
): Promise<Answer> {
	return await new Promise((resolve, reject) => {
		const outgoing = request(
			url,
			{ method: body ? "POST" : "GET", agent },
			(incoming) => {
				readBody(incoming).then(
					(text) =>
						resolve({
							status: incoming.statusCode ?? 0,
							connection: incoming.headers.connection,
							body: text,
						}),
					reject,
				);
			},
		);
		outgoing.on("error", reject);
		outgoing.end(body ? JSON.stringify(body) : undefined);
	});
}

/** An organization with one project, deployment, queue, workflow and timer. */
export function createScope(prefix: string) {
	const organizationId = `${prefix}-org`;
	const projectId = `${prefix}-project`;
	const deploymentId = `${prefix}-deployment`;
	const queueId = `${prefix}-queue`;
	const workflowId = `${prefix}-workflow`;
	const timerId = `${prefix}-timer`;
	const deploymentHost = `${prefix}.example.test`;

	async function remove(): Promise<void> {
		const bindings = await db.query.projectCronBinding.findMany({
			where: { projectId },
			columns: { id: true },
		});
		if (bindings.length > 0) {
			await db.delete(tables.cronExecution).where(
				inArray(
					tables.cronExecution.projectCronBindingId,
					bindings.map(({ id }) => id),
				),
			);
		}
		const executions = await db.query.workflowExecution.findMany({
			where: { workflowId },
			columns: { id: true },
		});
		if (executions.length > 0) {
			await db.delete(tables.workflowStepExecution).where(
				inArray(
					tables.workflowStepExecution.workflowExecutionId,
					executions.map(({ id }) => id),
				),
			);
		}
		await db
			.delete(tables.workflowExecution)
			.where(eq(tables.workflowExecution.workflowId, workflowId));
		await db
			.delete(tables.queueMessage)
			.where(eq(tables.queueMessage.queueId, queueId));
		await db
			.delete(tables.timerEntry)
			.where(eq(tables.timerEntry.timerId, timerId));
		await db
			.delete(tables.projectCronBinding)
			.where(eq(tables.projectCronBinding.projectId, projectId));
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.id, deploymentId));
		await db.delete(tables.project).where(eq(tables.project.id, projectId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}

	return {
		organizationId,
		projectId,
		deploymentId,
		queueId,
		workflowId,
		timerId,
		deploymentHost,
		remove,
		async create(): Promise<void> {
			await remove();
			await db.insert(tables.organization).values({
				id: organizationId,
				name: prefix,
				plan: OrganizationPlan.ENTERPRISE,
			});
			await db.insert(tables.project).values({
				id: projectId,
				name: prefix,
				organizationId,
				deploymentUrl: deploymentHost,
			});
			await db.insert(tables.deployment).values({
				id: deploymentId,
				projectId,
				commitSha: "0".repeat(40),
				url: `https://${deploymentHost}`,
			});
			await db
				.insert(tables.queue)
				.values({ id: queueId, name: prefix, organizationId });
			await db
				.insert(tables.workflow)
				.values({ id: workflowId, name: prefix, organizationId });
			await db
				.insert(tables.timer)
				.values({ id: timerId, name: prefix, organizationId });
		},
		async addCron(id: string, cronExpression: string): Promise<void> {
			await db.insert(tables.projectCronBinding).values({
				id,
				projectId,
				bindingName: id,
				cronExpression,
				// Skip the ticks of the past minute.
				lastTriggeredTick: Math.floor(Date.now() / 1000),
			});
		},
		async addMessages(ids: string[]): Promise<void> {
			await db.insert(tables.queueMessage).values(
				ids.map((id) => ({
					id,
					queueId,
					sourceProjectId: projectId,
					deploymentHost,
					payload: {},
				})),
			);
		},
		async addTimers(ids: string[]): Promise<void> {
			await db.insert(tables.timerEntry).values(
				ids.map((id) => ({
					id,
					timerId,
					sourceProjectId: projectId,
					deploymentHost,
					scheduledTime: new Date(),
				})),
			);
		},
		async addWorkflows(ids: string[]): Promise<void> {
			await db.insert(tables.workflowExecution).values(
				ids.map((id) => ({
					id,
					workflowId,
					sourceProjectId: projectId,
					workflowName: prefix,
					deploymentHost,
				})),
			);
		},
	};
}
