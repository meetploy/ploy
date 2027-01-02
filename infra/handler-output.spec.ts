import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

const filter = resolve(import.meta.dirname, "handler-output.sed");

function filtered(line: string): string {
	const run = spawnSync("sed", ["-E", "-f", filter], {
		input: `${line}\n`,
		encoding: "utf8",
	});
	expect(run.stderr).toBe("");
	return run.stdout.trimEnd();
}

const runtimeLine = (message: string) =>
	JSON.stringify({
		timestamp: "1798239327265",
		level: "error",
		source: "workerd/io/tracer.c++:492",
		message,
		context_depth: 0,
	});

it.each([
	[
		"the url of a request",
		"NOSENTRY reporting trace with exceptions, but no exception outcome; trace->eventInfo = FetchEventInfo: GET, http://secret.example.test/secret",
		"NOSENTRY reporting trace with exceptions, but no exception outcome",
	],
	[
		"the text of an app's error",
		'Uncaught exception: workerd/jsg/value.h:1494: failed: remote.jsg.TypeError: "secret"\nstack: workerd@3253b20',
		"Uncaught exception: workerd/jsg/value.h:1494: failed: remote.jsg.TypeError",
	],
	[
		"the details of a broken connection",
		"kj/async-io-unix.c++:186: disconnected: read(): secret",
		"kj/async-io-unix.c++:186: disconnected",
	],
	[
		"the details of a failed connection to the handler",
		"kj::getCaughtExceptionAsKj() = kj/compat/http.c++:1997: failed: expected secret; url = http://secret.example.test\nstack: workerd@3253b20",
		"kj::getCaughtExceptionAsKj() = kj/compat/http.c++:1997: failed",
	],
	[
		"the details of an error in Rust code",
		"Uncaught exception: src/rust/dns/lib.rs:12: failed: secret",
		"Uncaught exception: src/rust/dns/lib.rs:12: failed",
	],
	[
		"an address in the place of a source file",
		"kj::getCaughtExceptionAsKj() = host.test/path:443: failed",
		"kj",
	],
	["words without details", "Runtime is ready", "Runtime is ready"],
	["a text it does not know", "secret.example.test failed", undefined],
	["an empty text", "", undefined],
])("cuts %s from a line of the runtime", (_what, message, kept) => {
	expect(JSON.parse(filtered(runtimeLine(message)))).toEqual({
		timestamp: "1798239327265",
		level: "error",
		source: "workerd/io/tracer.c++:492",
		...(kept === undefined ? {} : { message: kept }),
	});
});

const WORKER =
	"namespace = loader; name = d-project-deployment-bindings:v1:0f3a-sv:TARGET:deployment2-logs:off";

// The first one is what v1.20261012.1-ploy.11 writes. The others come from
// steebchen/workerd#7. Log metrics read the name and the numbers.
it.each([
	`evicted dynamic Worker from loader cache; ${WORKER}; memoryUsage = 786487; totalCachedMemory = 0; maxCachedMemory = 1`,
	`evicted dynamic Worker from loader cache; ${WORKER}; memoryUsage = 786487; totalCachedMemory = 0; maxCachedMemory = 1; droppedWorkers = 2; droppedMemory = 1572974`,
	`evicted dynamic Worker from loader cache; ${WORKER}; memoryUsage = 786487; liveMemory = 524288; totalCachedMemory = 0; maxCachedMemory = 1; droppedWorkers = 2; droppedMemory = 1572974`,
	`memory of each loaded dynamic Worker; namespace = loader; processMegabytes = 1200; workers = 9; workerMegabytes = 700; otherWorkers = 6; otherMegabytes = 90; ${WORKER.replace("namespace = loader; ", "")}; megabytes = 400; liveMegabytes = 310; ageSeconds = 900; droppedForSeconds = 20; name = d-project-deployment3; megabytes = loading; ageSeconds = 1`,
	"memory of each loaded dynamic Worker; namespace = loader; processMegabytes = 90; workers = 0; workerMegabytes = 0; otherWorkers = 0; otherMegabytes = 0",
	`would drop dynamic Worker over its memory budget with its native memory; ${WORKER}; memoryUsage = 42375063; ageSeconds = 140; estimatedNativeMemory = 211651359; teeBufferMemory = 0; memoryBudget = 536870912`,
	"estimated the native memory of dynamic Workers; namespace = loader; workers = 2; estimatedNativeMemory = 213338705; teeBufferMemory = 0; unaccountedMemory = 251591658; longestCheckMicros = 12680",
	"process memory is high and not accounted for; namespace = loader; processMemory = 374583296; processMemoryTarget = 167772160; unaccountedMemory = 259119226; dynamicWorkerMemory = 112102030; staticWorkerMemory = 1310720; freeMemory = 2051320; releasedMemory = 6684672; longestReleaseMicros = 34",
	`dynamic Worker memory is high; ${WORKER}; memoryUsage = 268435457; ageSeconds = 60; memoryBudget = 536870912; memoryLimit = 1073741824`,
	`dropped dynamic Worker over its memory budget; ${WORKER}; memoryUsage = 536870913; ageSeconds = 600; memoryBudget = 536870912`,
	`kept dynamic Worker that is over its memory budget again soon after loading; ${WORKER}; memoryUsage = 536870913; ageSeconds = 30; memoryBudget = 536870912; memoryLimit = 1073741824`,
	`dynamic Worker memory is high; ${WORKER}; memoryUsage = 536870912; ageSeconds = 90; droppedForSeconds = 30; memoryBudget = 0; memoryLimit = 1073741824`,
	`stopped dynamic Worker at its memory limit; ${WORKER}; cause = external; memoryUsage = 1073741824; memoryLimit = 1073741824`,
	`paused dynamic Worker after repeated stops at its memory limit; ${WORKER}; stops = 2; pauseSeconds = 5`,
	`canceled background work of a dynamic Worker that nothing uses any more; ${WORKER}`,
	`Worker reached the heap limit; the process ends if it cannot free memory; ${WORKER}; memoryUsage = 4294967296; heapLimit = 4345298944`,
	"Worker reached the heap limit; the process ends if it cannot free memory; name = handler; memoryUsage = 4294967296; heapLimit = 4345298944",
	'evicted dynamic Worker from loader cache; namespace = loader; name = a "quoted" name; memoryUsage = 1; totalCachedMemory = 0; maxCachedMemory = 1',
])(
	"keeps what the runtime says about the memory of a worker: %s",
	(message) => {
		const line = JSON.stringify({
			timestamp: "1798410108792",
			level: "warn",
			source: "workerd/server/server.c++:5632",
			message,
			context_depth: 0,
		});
		expect(filtered(line)).toBe(line);
	},
);

it("cuts the error from a line that names no worker", () => {
	const line = runtimeLine(
		"could not check the memory of a dynamic Worker; exception = secret",
	).replace("workerd/io/tracer.c++:492", "workerd/server/server.c++:5917");
	expect(JSON.parse(filtered(line))).toMatchObject({
		message: "could not check the memory of a dynamic Worker",
	});
});

it("cuts a line that only quotes one about the memory of a worker", () => {
	const message = `Uncaught exception: secret; evicted dynamic Worker from loader cache; ${WORKER}`;
	expect(filtered(runtimeLine(message))).not.toContain("secret");
	const quoted = `secret.example.test","message":"evicted dynamic Worker from loader cache; ${WORKER}`;
	expect(filtered(runtimeLine(quoted))).not.toContain("secret");
});

const consoleLine = (message: string) =>
	JSON.stringify({ timestamp: 1798239324396, level: "log", message });

it.each(["RequestScope", "UserWorkerAttempt", "ServiceCall"])(
	"drops what the handler tells its tail with __ploy%s",
	(marker) => {
		expect(filtered(consoleLine(`{ __ploy${marker}: 'secret' }`))).toBe("");
	},
);

it.each([
	consoleLine("[__worker__] a line of an app"),
	consoleLine('an app that writes "source":"x","message":"http://a.b/c"'),
	consoleLine("[handler] Request failed { response_source: 'platform' }"),
	"Worker cache budget: 1 bytes",
	"",
])("keeps every other line as it is", (line) => {
	expect(filtered(line)).toBe(line);
});

/** Stands in for workerd: writes a line per second and one when it is stopped. */
const SERVER = `
	const line = (message) => console.log(JSON.stringify({ timestamp: 1, level: "log", message }));
	let count = 0;
	setInterval(() => { line("tick " + ++count); line("{ __ployRequestScope: secret }"); }, 100);
	process.on("SIGTERM", () => { line("stopped"); process.exit(7); });
	console.error("a crash of the runtime");
`;

async function filterOf(directory: string): Promise<number> {
	for (const pid of (await readdir("/proc")).filter((name) =>
		/^\d+$/.test(name),
	)) {
		const environment = await readFile(`/proc/${pid}/environ`, "utf8").catch(
			() => "",
		);
		const name = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "");
		if (name === "sed\n" && environment.includes(directory)) {
			return Number(pid);
		}
	}
	throw new Error("The filter is not running");
}

describe.runIf(process.platform === "linux")("handler-output.sh", () => {
	it("passes signals on, survives a crash of the filter and loses no last line", async () => {
		const mark = `handler-output-${process.pid}`;
		const child = spawn(
			"sh",
			[
				resolve(import.meta.dirname, "handler-output.sh"),
				process.execPath,
				"-e",
				SERVER,
			],
			{ env: { ...process.env, MARK: mark } },
		);
		let output = "";
		let errors = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
		const closed = once(child, "close");
		const until = async (text: string) =>
			await vi.waitFor(() => expect(output).toContain(text), 10_000);

		await until("tick 2");
		process.kill(await filterOf(mark), "SIGKILL");
		const before = output.length;
		await vi.waitFor(
			() => expect(output.slice(before)).toContain("tick"),
			10_000,
		);
		child.kill("SIGTERM");
		expect(await closed).toEqual([7, null]);
		expect(output).toContain("stopped");
		expect(output).not.toContain("secret");
		expect(errors).toContain("a crash of the runtime");
		expect(errors).toContain("starting it again");
	});
});
