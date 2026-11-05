import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	writeFileSync,
	chmodSync,
	chownSync,
	readdirSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
	parseExecutionJson,
} from "@meetploy/sandbox-core";

import {
	ExecutionGuestRpc,
	executionGuestRpcBridge,
} from "./execution-guest-rpc.js";

import type { Readable } from "node:stream";

const BASE = "/run/ploy/execution-controller",
	HELPER = `${BASE}/controller.mjs`,
	SOCKET = `${BASE}/control.sock`;
const CAPS = Object.freeze({
	bootstrapPinned: false,
	executionControl: false,
	snapshot: false,
	restore: false,
	hostedRecovery: false,
});
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
	hash = z.string().regex(/^[a-f0-9]{64}$/),
	time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const assignmentSchema = z
	.object({
		organizationId: id,
		projectId: id,
		allocationId: id,
		attemptId: id,
		epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		bootId: id,
		physicalId: id.refine((v) => v.startsWith("_ploy:private-execution:v2:")),
		scopeHash: hash,
		recipeSha256: hash,
		absoluteDeadline: time,
	})
	.strict();
const origin = z
	.string()
	.max(2048)
	.refine((value) => {
		try {
			const u = new URL(value);
			return (
				u.protocol === "https:" &&
				u.origin === value &&
				!u.username &&
				!u.password
			);
		} catch {
			return false;
		}
	});
export const executionGuestControllerPublicBootstrapSchema = z
	.object({
		trust: executionRegistrationPublicTrustSchema,
		operatorOrigin: origin,
	})
	.strict();
const challengeSchema = z.object({ challenge: hash, challengeIssuedAt: time });
export const executionGuestControllerInstallSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("root-controller-bootstrap"),
		assignment: assignmentSchema,
		publicBootstrap: executionGuestControllerPublicBootstrapSchema,
		challenge: hash,
		challengeIssuedAt: time,
	})
	.strict()
	.refine(
		(v) =>
			v.publicBootstrap.trust.organizationId === v.assignment.organizationId &&
			v.publicBootstrap.trust.projectId === v.assignment.projectId,
	);
const stateSchema = assignmentSchema
	.extend({
		rootBootId: z.string().uuid(),
		controllerInstanceId: z.string().uuid(),
		pid: z.number().int().positive().max(4194304),
		processStart: z.string().regex(/^[0-9]{1,64}$/),
	})
	.strict();
const observeSchema = stateSchema
	.omit({ pid: true, processStart: true })
	.extend(challengeSchema.shape)
	.strict();
function unavailable(): never {
	throw new Error("EXECUTION_CONTROLLER_UNKNOWN");
}
function sha(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function protectedPath(path: string): void {
	let current = "";
	for (const part of ["/", ...path.split("/").filter(Boolean)]) {
		current =
			part === "/" ? "/" : current === "/" ? `/${part}` : `${current}/${part}`;
		const stat = lstatSync(current);
		if (
			stat.isSymbolicLink() ||
			stat.uid !== 0 ||
			stat.gid !== 0 ||
			(stat.mode & 0o022) !== 0
		) {
			unavailable();
		}
	}
}
function syncDirectory(path: string): void {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
function readPrivate(path: string, max = 65536): Buffer {
	protectedPath(path);
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.uid !== 0 ||
			before.gid !== 0 ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== 0o400 ||
			before.size < 1 ||
			before.size > max
		) {
			unavailable();
		}
		const bytes = Buffer.alloc(max + 1);
		let count = 0,
			n = 0;
		while ((n = readSync(fd, bytes, count, bytes.length - count, null)) > 0) {
			count += n;
			if (count > max) {
				unavailable();
			}
		}
		const after = fstatSync(fd);
		if (
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			count !== before.size ||
			after.nlink !== 1
		) {
			unavailable();
		}
		return bytes.subarray(0, count);
	} finally {
		closeSync(fd);
	}
}
function writeNew(path: string, bytes: Uint8Array): void {
	const fd = openSync(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o400,
	);
	try {
		fchownSync(fd, 0, 0);
		writeFileSync(fd, bytes);
		fchmodSync(fd, 0o400);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	syncDirectory(BASE);
}
function actorPids(): number[] {
	const result: number[] = [];
	for (const name of readdirSync("/proc")) {
		if (!/^[0-9]+$/.test(name)) {
			continue;
		}
		try {
			const status = readFileSync(`/proc/${name}/status`, "utf8");
			const match = /^Uid:\s+(.*)$/m.exec(status);
			if (
				match?.[1]
					.trim()
					.split(/\s+/)
					.some((uid) => [10001, 10002].includes(Number(uid))) &&
				!/^State:\s+Z/m.test(status)
			) {
				result.push(Number(name));
			}
		} catch (error) {
			if (
				!["ENOENT", "ESRCH"].includes(
					(error as NodeJS.ErrnoException).code ?? "",
				)
			) {
				throw error;
			}
		}
	}
	return result;
}
function processStart(pid: number): string {
	const status = readFileSync(`/proc/${pid}/status`, "utf8"),
		args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
	if (
		!/^Uid:\s+0\s+0\s+0\s+0\s*$/m.test(status) ||
		/^State:\s+Z/m.test(status) ||
		args[1] !== HELPER ||
		args[2] !== "serve" ||
		args[3] !== ""
	) {
		unavailable();
	}
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}
function fresh(value: { challengeIssuedAt: number }): void {
	const now = Date.now();
	if (
		value.challengeIssuedAt > now + 1000 ||
		now - value.challengeIssuedAt > 5000
	) {
		unavailable();
	}
}
function parse(bytes: Buffer): unknown {
	return parseExecutionJson(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes),
	);
}
async function boundedJson(stream: Readable, max = 65536): Promise<unknown> {
	return await new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let count = 0,
			done = false;
		const finish = (error?: Error) => {
			if (done) {
				return;
			}
			done = true;
			clearTimeout(timer);
			if (error) {
				stream.destroy();
				reject(error);
			} else {
				try {
					resolve(parse(Buffer.concat(chunks)));
				} catch {
					reject(new Error("EXECUTION_CONTROLLER_UNKNOWN"));
				}
			}
		};
		const timer = setTimeout(
			() => finish(new Error("EXECUTION_CONTROLLER_UNKNOWN")),
			3000,
		);
		stream.on("data", (chunk) => {
			const bytes = Buffer.from(chunk);
			count += bytes.length;
			if (count > max) {
				finish(new Error("EXECUTION_CONTROLLER_UNKNOWN"));
			} else {
				chunks.push(bytes);
			}
		});
		stream.once("end", () => finish());
		stream.once("error", () =>
			finish(new Error("EXECUTION_CONTROLLER_UNKNOWN")),
		);
		stream.once("close", () =>
			finish(new Error("EXECUTION_CONTROLLER_UNKNOWN")),
		);
	});
}
function currentState() {
	const state = stateSchema.parse(parse(readPrivate(`${BASE}/state.json`)));
	if (
		Date.now() >= state.absoluteDeadline ||
		processStart(state.pid) !== state.processStart ||
		sha(readPrivate(HELPER, 1048576)) !== state.recipeSha256
	) {
		unavailable();
	}
	return state;
}
async function observe(raw: unknown) {
	const request = observeSchema.parse(raw);
	fresh(request);
	const state = currentState(),
		{ challenge, challengeIssuedAt, ...expected } = request;
	const { pid: _pid, processStart: _start, ...actual } = state;
	if (!same(actual, expected)) {
		unavailable();
	}
	protectedPath(SOCKET);
	const socketStat = lstatSync(SOCKET);
	if (
		!socketStat.isSocket() ||
		socketStat.uid !== 0 ||
		socketStat.gid !== 0 ||
		(socketStat.mode & 0o777) !== 0o600
	) {
		unavailable();
	}
	const socket = createConnection(SOCKET);
	const response = boundedJson(socket, 16384);
	socket.end(JSON.stringify({ ...request, challenge, challengeIssuedAt }));
	const value = observationSchema.parse(await response),
		{
			state: _state,
			challenge: replyChallenge,
			observedAt,
			noAgent: _noAgent,
			runtimeCapabilities: _caps,
			...observed
		} = value;
	fresh(request);
	if (
		replyChallenge !== request.challenge ||
		observedAt < request.challengeIssuedAt - 1000 ||
		observedAt > Date.now() + 1000 ||
		!same(observed, state) ||
		!same(currentState(), state)
	) {
		unavailable();
	}
	return value;
}
async function serve(): Promise<void> {
	if (!process.send || fileURLToPath(import.meta.url) !== HELPER) {
		unavailable();
	}
	const intent = z
		.object({ assignment: assignmentSchema, publicBootstrapSha256: hash })
		.strict()
		.parse(parse(readPrivate(`${BASE}/intent.json`)));
	const bootstrapBytes = readPrivate(`${BASE}/public-bootstrap.json`, 32768),
		bootstrap = executionGuestControllerPublicBootstrapSchema.parse(
			parse(bootstrapBytes),
		);
	if (
		sha(bootstrapBytes) !== intent.publicBootstrapSha256 ||
		sha(readPrivate(HELPER, 1048576)) !== intent.assignment.recipeSha256 ||
		actorPids().length !== 0
	) {
		unavailable();
	}
	const startedMono = performance.now(),
		startedWall = Date.now(),
		remaining = intent.assignment.absoluteDeadline - startedWall;
	if (remaining <= 0 || remaining > 86400000) {
		unavailable();
	}
	const end = startedMono + remaining,
		expired = () =>
			Date.now() < startedWall ||
			Date.now() >= intent.assignment.absoluteDeadline ||
			performance.now() < startedMono ||
			performance.now() >= end;
	const state = stateSchema.parse({
		...intent.assignment,
		rootBootId: randomUUID(),
		controllerInstanceId: randomUUID(),
		pid: process.pid,
		processStart: processStart(process.pid),
	});
	writeNew(`${BASE}/state.json`, executionSignedBytes(state));
	const target = {
		organizationId: state.organizationId,
		projectId: state.projectId,
		allocationId: state.allocationId,
		attemptId: state.attemptId,
		epoch: state.epoch,
		bootId: state.bootId,
		physicalSandboxId: state.physicalId,
		assignedScopeHash: state.scopeHash,
		platformControllerSha256: state.recipeSha256,
		rootBootId: state.rootBootId,
		controllerInstanceId: state.controllerInstanceId,
		originalExecutionExpiresAt: state.absoluteDeadline,
	};
	const rpc = new ExecutionGuestRpc(
		executionSignedBytes({ target, ...bootstrap }).toString("utf8"),
	);
	await rpc.listen();
	let count = 0;
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		socket.on("error", () => {});
		void (async () => {
			const request = observeSchema.parse(await boundedJson(socket, 16384));
			fresh(request);
			const {
					challenge,
					challengeIssuedAt: _challengeIssuedAt,
					...expected
				} = request,
				{ pid: _pid, processStart: _start, ...actual } = state;
			if (
				!same(expected, actual) ||
				expired() ||
				actorPids().length !== 0 ||
				count >= 1024 ||
				!same(currentState(), state)
			) {
				unavailable();
			}
			writeNew(`${BASE}/challenge-${challenge}`, Buffer.from("used"));
			count++;
			if (expired()) {
				unavailable();
			}
			socket.end(
				JSON.stringify({
					state: "controller-ready",
					...state,
					challenge,
					observedAt: Date.now(),
					noAgent: true,
					runtimeCapabilities: CAPS,
				}),
			);
		})().catch(() =>
			socket.end(
				JSON.stringify({ state: "unknown", runtimeCapabilities: CAPS }),
			),
		);
	});
	server.on("error", () => {
		rpc.close();
		process.exit(1);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(SOCKET, resolve);
	});
	chownSync(SOCKET, 0, 0);
	chmodSync(SOCKET, 0o600);
	syncDirectory(BASE);
	if (expired()) {
		unavailable();
	}
	process.send("ready");
	process.disconnect();
	setInterval(() => {
		if (expired()) {
			rpc.close();
			server.close();
			process.exit(0);
		}
	}, 50);
}
async function install(raw: unknown) {
	const input = executionGuestControllerInstallSchema.parse(raw);
	fresh(input);
	const source = readPrivate(fileURLToPath(import.meta.url), 1048576),
		bootstrap = executionSignedBytes(input.publicBootstrap);
	protectedPath(realpathSync(process.execPath));
	if (
		sha(source) !== input.assignment.recipeSha256 ||
		bootstrap.length > 32768 ||
		input.assignment.absoluteDeadline <= Date.now() ||
		input.assignment.absoluteDeadline - Date.now() > 86400000 ||
		actorPids().length !== 0
	) {
		unavailable();
	}
	for (const path of [
		"/var/lib/ploy/agent-state",
		"/run/ploy/private-profiles",
		"/run/ploy/controls",
	]) {
		try {
			lstatSync(path);
			unavailable();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
		}
	}
	try {
		mkdirSync("/run/ploy", { mode: 0o700 });
		syncDirectory("/run");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			throw error;
		}
	}
	protectedPath("/run/ploy");
	mkdirSync(BASE, { mode: 0o500 });
	syncDirectory("/run/ploy");
	writeNew(
		`${BASE}/intent.json`,
		executionSignedBytes({
			assignment: input.assignment,
			publicBootstrapSha256: sha(bootstrap),
		}),
	);
	writeNew(`${BASE}/public-bootstrap.json`, bootstrap);
	writeNew(HELPER, source);
	fresh(input);
	const child = spawn(process.execPath, [HELPER, "serve"], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore", "ipc"],
		env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
	});
	let ready = false;
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("EXECUTION_CONTROLLER_UNKNOWN")),
				3000,
			);
			const fail = () => {
				clearTimeout(timer);
				reject(new Error("EXECUTION_CONTROLLER_UNKNOWN"));
			};
			child.once("error", fail);
			child.once("exit", fail);
			child.once("message", (message) => {
				clearTimeout(timer);
				if (message !== "ready") {
					fail();
				} else {
					ready = true;
					resolve();
				}
			});
		});
	} finally {
		if (!ready) {
			child.kill("SIGKILL");
		}
		if (child.connected) {
			child.disconnect();
		}
		child.unref();
	}
	const state = currentState();
	return await observe({
		...input.assignment,
		rootBootId: state.rootBootId,
		controllerInstanceId: state.controllerInstanceId,
		challenge: input.challenge,
		challengeIssuedAt: input.challengeIssuedAt,
	});
}
async function controllerMain(): Promise<void> {
	if (
		process.platform !== "linux" ||
		process.getuid?.() !== 0 ||
		process.getgid?.() !== 0
	) {
		unavailable();
	}
	process.umask(0o077);
	const mode = process.argv[2];
	if (mode === "recipient-rpc") {
		const enteredMono = performance.now(),
			enteredWall = Date.now();
		if (
			process.argv.length !== 5 ||
			fileURLToPath(import.meta.url) !== HELPER
		) {
			unavailable();
		}
		currentState();
		const response = await executionGuestRpcBridge(
			process.argv[3],
			process.argv[4],
		);
		currentState();
		const bytes = executionSignedBytes(response),
			wall = Date.now(),
			elapsed = performance.now() - enteredMono;
		if (
			wall < enteredWall ||
			enteredWall < response.issuedAt ||
			wall >= response.expiresAt ||
			elapsed < 0 ||
			elapsed >= Math.min(3000, response.expiresAt - enteredWall)
		) {
			unavailable();
		}
		process.stdout.write(bytes.toString("utf8"));
		return;
	}
	if (process.argv.length !== 3) {
		unavailable();
	}
	if (mode === "serve") {
		await serve();
		return;
	}
	if (mode !== "install" && mode !== "observe") {
		unavailable();
	}
	const input = await boundedJson(process.stdin);
	const result =
		mode === "install" ? await install(input) : await observe(input);
	process.stdout.write(JSON.stringify(result));
}
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	void main().catch(() => {
		process.stdout.write(
			JSON.stringify({ state: "unknown", runtimeCapabilities: CAPS }),
		);
		process.exitCode = 1;
	});
}
const observationSchema = stateSchema
	.extend({
		state: z.literal("controller-ready"),
		challenge: hash,
		observedAt: time,
		noAgent: z.literal(true),
		runtimeCapabilities: z
			.object({
				bootstrapPinned: z.literal(false),
				executionControl: z.literal(false),
				snapshot: z.literal(false),
				restore: z.literal(false),
				hostedRecovery: z.literal(false),
			})
			.strict(),
	})
	.strict();
function reportFailure(): void {
	const result =
		process.argv[2] === "recipient-rpc"
			? { version: 1, authorityClass: "root-transport-error", state: "unknown" }
			: { state: "unknown", runtimeCapabilities: CAPS };
	process.stdout.write(JSON.stringify(result));
	process.exitCode = 1;
}
async function main(): Promise<void> {
	try {
		await controllerMain();
	} catch {
		reportFailure();
	}
}
