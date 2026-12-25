import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

/**
 * Connects the builds of a CI job to the private Turborepo cache.
 *
 *     node .github/build-cache.mts start
 *     node .github/build-cache.mts report
 *
 * Turborepo waits for a dead cache again before every build step. So `start`
 * puts a guard between the two: the first request that fails or takes too long
 * turns the cache off for the rest of the job. `report` says what happened.
 *
 * Only a save that the server answers with 412, 429 or 5xx does not count as
 * such a failure. It happens when several jobs save the same entry at once.
 */

/** Larger entries are not saved: to load them costs more than to build again. */
export const MAX_ENTRY_BYTES = 5_000_000;

interface Upstream {
	api: string;
	token: string;
	/** Until the first byte of an entry arrives. A server may start for it. */
	firstByteMs?: number;
	/** To load a whole entry. */
	loadMs?: number;
	/** To save an entry, and for all failed saves of the job together. */
	saveMs?: number;
}

export interface Summary {
	hits: number;
	misses: number;
	saved: number;
	/** The server failed to save them, or saving had stopped by then. */
	notSaved: number;
	/** Not saved because of their size. */
	tooLarge: number;
	/** Loaded, but built and saved again: the signature did not match. */
	rejected: number;
	/** Why the cache was turned off, if it was. */
	problem?: string;
}

export function createGuard({
	api,
	token,
	firstByteMs = 10_000,
	loadMs = 20_000,
	saveMs = 5_000,
}: Upstream): http.Server {
	const summary: Summary = {
		hits: 0,
		misses: 0,
		saved: 0,
		notSaved: 0,
		tooLarge: 0,
		rejected: 0,
	};
	const loaded = new Set<string | undefined>();
	const running = new Set<() => void>();
	const runningSaves = new Set<() => void>();
	let failedSavesMs = 0;
	const { request } = api.startsWith("https:") ? https : http;

	const turnOff = (problem: string) => {
		summary.problem ??= problem;
		for (const stop of [...running]) {
			stop();
		}
	};

	const answer = (res: ServerResponse, status: number, body: unknown) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};

	/** A miss for a read. A write counts as done, so nothing is repeated. */
	const answerWithoutCache = (req: IncomingMessage, res: ServerResponse) => {
		if (res.headersSent) {
			res.destroy();
			return;
		}
		req.resume();
		answer(res, req.method === "PUT" ? 202 : 404, { urls: [] });
	};

	const forward = (req: IncomingMessage, res: ServerResponse) => {
		const write = req.method === "PUT";
		const started = performance.now();
		const headers = { ...req.headers, authorization: `Bearer ${token}` };
		delete headers.host;
		const call = request(`${api.replace(/\/+$/, "")}${req.url}`, {
			method: req.method,
			headers,
		});

		const finish = () => {
			clearTimeout(firstByte);
			clearTimeout(total);
			running.delete(stop);
			runningSaves.delete(notSaved);
		};
		const stop = () => {
			finish();
			req.unpipe(call);
			call.destroy();
			answerWithoutCache(req, res);
		};
		const notSaved = () => {
			summary.notSaved++;
			stop();
		};
		const late = (ms: number) => () =>
			turnOff(
				`${write ? "saving" : "loading"} an entry took more than ${ms / 1000} seconds`,
			);
		const firstByte = write
			? undefined
			: setTimeout(late(firstByteMs), firstByteMs);
		const totalMs = write ? saveMs : loadMs;
		const total = setTimeout(late(totalMs), totalMs);
		running.add(stop);
		if (write) {
			runningSaves.add(notSaved);
		}

		const fail = (error: Error) => {
			if (running.has(stop)) {
				turnOff(`the connection failed: ${error.message || error.name}`);
			}
		};
		call.on("error", fail);
		call.on("response", (reply) => {
			clearTimeout(firstByte);
			reply.on("error", fail);
			const status = reply.statusCode ?? 0;
			const found = status === 200;
			if (write && (status === 412 || status === 429 || status >= 500)) {
				notSaved();
				failedSavesMs += performance.now() - started;
				if (failedSavesMs >= saveMs) {
					for (const giveUp of [...runningSaves]) {
						giveUp();
					}
				}
				return;
			}
			if (write ? status < 200 || status > 299 : !found && status !== 404) {
				turnOff(`the server answered with status ${status}`);
				return;
			}
			if (!write && found && !reply.headers["x-artifact-tag"]) {
				turnOff("the server returned an entry without its signature");
				return;
			}
			res.writeHead(status, reply.headers);
			reply.pipe(res);
			reply.on("end", () => {
				finish();
				if (!write && found) {
					loaded.add(req.url);
				}
				summary[write ? "saved" : found ? "hits" : "misses"]++;
			});
		});
		if (write && !req.headers["content-length"]) {
			let bytes = 0;
			req.on("data", (part: Buffer) => {
				bytes += part.length;
				// The server drops an upload that breaks off before its end.
				if (bytes > MAX_ENTRY_BYTES && running.has(stop)) {
					summary.tooLarge++;
					stop();
				}
			});
		}
		req.pipe(call);
	};

	return http.createServer((req, res) => {
		const { pathname } = new URL(req.url ?? "/", "http://guard");
		res.on("error", () => undefined);
		if (req.method === "PUT" && loaded.delete(req.url)) {
			summary.hits--;
			summary.rejected++;
		}
		if (pathname === "/summary") {
			answer(res, 200, summary);
		} else if (pathname === "/v8/artifacts/status") {
			answer(res, 200, { status: "enabled" });
		} else if (pathname === "/v8/artifacts/events") {
			req.resume();
			answer(res, 200, {});
		} else if (summary.problem) {
			answerWithoutCache(req, res);
		} else if (
			req.method === "PUT" &&
			Number(req.headers["content-length"]) > MAX_ENTRY_BYTES
		) {
			summary.tooLarge++;
			answerWithoutCache(req, res);
		} else if (req.method === "PUT" && failedSavesMs >= saveMs) {
			summary.notSaved++;
			answerWithoutCache(req, res);
		} else {
			forward(req, res);
		}
	});
}

const warn = (text: string) =>
	console.log(`::warning title=Build cache not used::${text}`);

/** The settings for the guard, or why there are none. */
export function readSettings(env: NodeJS.ProcessEnv): string | undefined {
	const names = ["TURBO_API", "TURBO_TEAM", "TURBO_TOKEN"];
	const missing = [...names, "TURBO_REMOTE_CACHE_SIGNATURE_KEY"].filter(
		(name) => !env[name],
	);
	if (missing.length > 0) {
		return `${missing.join(", ")} not set in the repository settings`;
	}
	if (!/^https?:\/\/\S+$/.test(env.TURBO_API!)) {
		return "TURBO_API is not a web address";
	}
	return /^\S{32,}$/.test(env.TURBO_REMOTE_CACHE_SIGNATURE_KEY!)
		? undefined
		: "TURBO_REMOTE_CACHE_SIGNATURE_KEY needs 32 characters and no space";
}

function start(): void {
	const { env } = process;
	if (!env.TURBO_API) {
		console.log("No remote build cache is configured.");
		return;
	}
	const problem = readSettings(env);
	if (problem) {
		warn(problem);
		return;
	}
	const guard = spawn(
		process.execPath,
		[fileURLToPath(import.meta.url), "serve"],
		{ detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
	);
	guard.once("message", (port) => {
		// The builds get the address of the guard and never the real token.
		const settings = {
			TURBO_API: `http://127.0.0.1:${String(port)}`,
			TURBO_TEAM: env.TURBO_TEAM,
			TURBO_TOKEN: "guard",
			TURBO_REMOTE_CACHE_SIGNATURE_KEY: env.TURBO_REMOTE_CACHE_SIGNATURE_KEY,
		};
		appendFileSync(
			env.GITHUB_ENV!,
			Object.entries(settings)
				.map(([name, value]) => `${name}=${value}\n`)
				.join(""),
		);
		console.log("The builds of this job use the remote build cache.");
		guard.disconnect();
		guard.unref();
	});
	guard.once("exit", () => warn("its guard did not start"));
}

function serve(): void {
	const { TURBO_API: api = "", TURBO_TOKEN: token = "" } = process.env;
	const guard = createGuard({ api, token });
	guard.on("request", (req, res) => {
		// The report is the last thing a job asks for.
		if (req.url === "/summary") {
			res.on("finish", () => process.exit());
		}
	});
	guard.listen(0, "127.0.0.1", () =>
		process.send?.((guard.address() as AddressInfo).port),
	);
}

async function report(): Promise<void> {
	const { TURBO_API: api, GITHUB_STEP_SUMMARY: file } = process.env;
	if (!api) {
		return;
	}
	try {
		const response = await fetch(`${api}/summary`, {
			signal: AbortSignal.timeout(2_000),
		});
		const summary = (await response.json()) as Summary;
		const { hits, misses, rejected, saved, notSaved, tooLarge, problem } =
			summary;
		const text = `Build cache: ${hits} loaded, ${misses} not found, ${rejected} rejected, ${saved} saved, ${notSaved} not saved, ${tooLarge} left out over ${MAX_ENTRY_BYTES / 1e6} MB`;
		console.log(text);
		if (file) {
			appendFileSync(file, `${text}\n`);
		}
		if (problem) {
			warn(`it was turned off during the job, because ${problem}`);
		}
		if (rejected > 0) {
			warn(`the signature of ${rejected} entries did not match`);
		}
	} catch (error) {
		warn(`its guard stopped: ${String(error)}`);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const command = { start, serve, report }[process.argv[2] ?? ""];
	if (!command) {
		throw new Error("Usage: build-cache.mts start | report");
	}
	await command();
}
