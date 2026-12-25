import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test as vitestTest,
	vi,
} from "vitest";

import {
	containerState,
	createInternalNetwork,
	createVolume,
	dockerAvailable,
	ensureImage,
	execInContainer,
	removeContainer,
	removeVolume,
	runContainer,
	runEgressProxy,
	stopContainer,
} from "@meetploy/sandbox-core";

import { ensureSandboxNetwork } from "./network.js";

import type * as SandboxCore from "@meetploy/sandbox-core";

const { suffix, proxyName, proxyImage, script } = vi.hoisted(() => {
	const id = String(process.hrtime.bigint());
	process.env.SANDBOX_NETWORK = `ploy-ready-net-${id}`;
	process.env.SANDBOX_EGRESS_NAME = `ploy-ready-egress-${id}`;
	return {
		suffix: id,
		proxyName: process.env.SANDBOX_EGRESS_NAME,
		proxyImage: process.env.SANDBOX_EGRESS_IMAGE ?? "node:22-bookworm-slim",
		script: { path: "" },
	};
});

// Everything is the real code and real Docker. Only the script the proxy runs is
// replaced, by one that starts to listen late.
vi.mock("@meetploy/sandbox-core", async (importOriginal) => {
	const core = await importOriginal<typeof SandboxCore>();
	return {
		...core,
		runEgressProxy: (options: Parameters<typeof core.runEgressProxy>[0]) =>
			core.runEgressProxy({ ...options, scriptHostPath: script.path }),
	};
});

const LISTEN_DELAY_MS = 2000;
const TEST_IMAGE = process.env.SANDBOX_NET_TEST_IMAGE ?? "busybox:latest";
const scope = {
	organizationId: "ready-org",
	projectId: "ready",
	bindingName: "Sandbox",
	externalId: "ready",
};
const network = `ploy-ready-net-${suffix}-ready`;
const sandboxName = `ploy-ready-sandbox-${suffix}`;
const volumeName = `ploy-ready-volume-${suffix}`;

const LATE_SCRIPT = `
process.on("SIGTERM", () => process.exit(1));
console.log("late proxy: starting");
setTimeout(() => {
	require("node:http")
		.createServer((_req, res) => res.end("answered by the proxy"))
		.listen(Number(process.env.PORT));
}, ${String(LISTEN_DELAY_MS)});
`;
const SILENT_SCRIPT = `
process.on("SIGTERM", () => process.exit(1));
console.log("silent proxy: waiting for a config that never comes");
setInterval(() => {}, 1000);
`;

function docker(...args: string[]): string {
	return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

const running: Promise<unknown>[] = [];

/** The clean-up waits for this call, also when the test has failed before. */
function track<T>(call: Promise<T>): Promise<T> {
	running.push(Promise.allSettled([call]));
	return call;
}

/** Tracks the whole test, because Vitest does not stop one that times out. */
function test(name: string, body: () => Promise<void>) {
	vitestTest(name, () => track(body()));
}

/** Id of the proxy container in any state, or "" if there is none. */
function proxyId(): string {
	return docker(
		...["ps", "-aq", "--no-trunc", "--filter", `name=^/${proxyName}$`],
	);
}

/** One request from a sandbox that is already running, through the proxy. */
async function requestFromSandbox(proxyUrl: string) {
	const { exitCode, stdout, stderr } = await execInContainer(
		sandboxName,
		"wget -T 5 -q -O - http://example.com/",
		{ env: { http_proxy: proxyUrl } },
	);
	return { exitCode, stdout, stderr: stderr.trim() };
}

const ANSWERED = { exitCode: 0, stdout: "answered by the proxy", stderr: "" };

describe.runIf(await dockerAvailable())("egress proxy readiness", () => {
	let scripts = "";
	let late = "";
	let silent = "";

	const direct = (readyTimeoutMs: number) => ({
		name: proxyName,
		image: proxyImage,
		network,
		scriptHostPath: script.path,
		port: 8080,
		readyTimeoutMs,
	});

	beforeAll(async () => {
		scripts = mkdtempSync(join(tmpdir(), "ploy-ready-"));
		late = join(scripts, "late.cjs");
		silent = join(scripts, "silent.cjs");
		writeFileSync(late, LATE_SCRIPT);
		writeFileSync(silent, SILENT_SCRIPT);
		script.path = late;
		await Promise.all([ensureImage(TEST_IMAGE), ensureImage(proxyImage)]);
		await createInternalNetwork(network);
		await createVolume(volumeName);
		await runContainer({
			name: sandboxName,
			image: TEST_IMAGE,
			volumeName,
			env: {},
			network,
		});
	}, 180000);

	// `docker rm -f` finds nothing, and reports no error, while the container is
	// still being created. So first every call has to end.
	afterEach(async () => {
		while (running.length > 0) {
			await Promise.all(running.splice(0));
		}
		script.path = late;
		docker("rm", "-f", "-v", proxyName);
		expect(proxyId()).toBe("");
	}, 90000);

	afterAll(async () => {
		await removeContainer(sandboxName);
		await removeVolume(volumeName);
		docker("network", "rm", network);
		rmSync(scripts, { recursive: true, force: true });
	}, 60000);

	test("a new proxy accepts connections when the start returns", async () => {
		const { proxyUrl } = await ensureSandboxNetwork(scope);
		expect(await requestFromSandbox(proxyUrl)).toEqual(ANSWERED);
		expect(docker("port", proxyName)).toBe("");
	});

	test("a stopped proxy accepts connections when it is started again", async () => {
		await ensureSandboxNetwork(scope);
		await stopContainer(proxyName);
		expect(await containerState(proxyName)).toBe("exited");

		const { proxyUrl } = await ensureSandboxNetwork(scope);
		expect(await requestFromSandbox(proxyUrl)).toEqual(ANSWERED);
	});

	test("a proxy that Docker restarts is waited for", async () => {
		await ensureSandboxNetwork(scope);
		docker("exec", proxyName, "sh", "-c", "kill -TERM 1");

		const { proxyUrl } = await ensureSandboxNetwork(scope);
		expect(await requestFromSandbox(proxyUrl)).toEqual(ANSWERED);
		expect(
			Number(docker("inspect", "-f", "{{.RestartCount}}", proxyName)),
		).toBeGreaterThan(0);
	});

	test("two sandboxes that start at the same moment share one ready proxy", async () => {
		const launch = async () => {
			const { proxyUrl } = await ensureSandboxNetwork(scope);
			return await requestFromSandbox(proxyUrl);
		};
		const answers = await Promise.all([track(launch()), track(launch())]);
		expect(answers).toEqual([ANSWERED, ANSWERED]);
	});

	test("a proxy that is ready already is kept and costs no wait", async () => {
		const { proxyUrl } = await ensureSandboxNetwork(scope);
		expect(await requestFromSandbox(proxyUrl)).toEqual(ANSWERED);
		const before = proxyId();

		const startedAt = Date.now();
		await ensureSandboxNetwork(scope);
		expect(Date.now() - startedAt).toBeLessThan(LISTEN_DELAY_MS);
		expect(proxyId()).toBe(before);
	});

	test("a proxy that never listens is reported and removed", async () => {
		script.path = silent;
		const error = await runEgressProxy(direct(1500)).then(
			() => null,
			(reason: unknown) => reason as Error,
		);
		expect(error?.message).toMatch(
			new RegExp(`${proxyName} is not ready after \\d{4} ms: .*ECONNREFUSED`),
		);
		expect(error?.message).toContain(
			"silent proxy: waiting for a config that never comes",
		);
		expect(await containerState(proxyName)).toBe("missing");

		script.path = late;
		const { proxyUrl } = await ensureSandboxNetwork(scope);
		expect(await requestFromSandbox(proxyUrl)).toEqual(ANSWERED);
	});

	test("a proxy without a way to the internet is not ready", async () => {
		docker(
			...["run", "-d", "--name", proxyName, "--network", network],
			...["-e", "PORT=8080", "-v", `${late}:/egress-proxy.cjs:ro`],
			...[proxyImage, "node", "/egress-proxy.cjs"],
		);
		await expect(
			runEgressProxy(direct(LISTEN_DELAY_MS + 1500)),
		).rejects.toThrow(/is not ready after \d{4} ms: no default route/);
		expect(await containerState(proxyName)).toBe("missing");
	});

	test("a running proxy is kept when the check itself cannot run", async () => {
		docker("run", "-d", "--name", proxyName, TEST_IMAGE, "sleep", "60");
		await expect(runEgressProxy(direct(1000))).rejects.toThrow(
			/is not ready after \d{4} ms: .*node/,
		);
		expect(await containerState(proxyName)).toBe("running");
	});

	test("a proxy container that cannot start is removed", async () => {
		await expect(
			runEgressProxy({ ...direct(1000), image: TEST_IMAGE }),
		).rejects.toThrow(/egress proxy run failed/);
		expect(await containerState(proxyName)).toBe("missing");
	});
});
