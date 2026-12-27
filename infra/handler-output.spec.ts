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
