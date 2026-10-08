import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// Drives a deployed worker through the handler and the sandbox control plane
// into a real provider, so it only runs when one is explicitly selected:
// SANDBOX_PROVIDER=boat with BOAT_API_KEY, or SANDBOX_PROVIDER=docker with a
// runtime image (SANDBOX_DEFAULT_IMAGE) that has git and node.
const provider = process.env.SANDBOX_PROVIDER;
const enabled =
	provider === "boat"
		? Boolean(process.env.BOAT_API_KEY)
		: provider === "docker";

interface ProcessInfo {
	id: string;
	status: string;
	exitCode: number | null;
}

describe.runIf(enabled)(`sandbox-simple build (${provider})`, () => {
	const ctx = createE2EContext({
		testSuiteName: "sandbox-simple",
		projectDirname: import.meta.dirname,
	});
	const sandboxId = `e2e-${Date.now()}`;
	const url = (path: string, params: Record<string, string> = {}) =>
		`${ctx.testConfig.deploymentBaseUrl}${path}?${new URLSearchParams({ id: sandboxId, ...params }).toString()}`;

	beforeAll(async () => {
		await setupE2EServices(ctx);
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(build.error).toBeUndefined();
		const upload = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 180000);

	afterAll(async () => {
		// Destroy through the worker, and directly through the control plane in
		// case setup or the handler failed, so no provider machine is left behind.
		await fetch(url("/destroy"), { method: "POST" }).catch(() => undefined);
		await fetch(`http://127.0.0.1:4006/v1/sandboxes/${sandboxId}/destroy`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				scope: {
					organizationId: ctx.testConfig.organizationId,
					projectId: ctx.testConfig.projectId,
					bindingName: "SANDBOX",
					externalId: sandboxId,
				},
			}),
		}).catch(() => undefined);
		await teardownE2EServices(ctx);
	}, 120000);

	test("execs a command", async () => {
		const res = await fetch(url("/exec"));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			stdout: "hello from ploy sandbox\n",
			exitCode: 0,
			success: true,
		});
	}, 300000);

	test.runIf(provider === "boat" && Boolean(process.env.BOAT_TEMPLATE))(
		"starts from the template with the agents preinstalled",
		async () => {
			const res = await fetch(
				url("/exec", {
					cmd: "empryo --version && claude --version && codex --version && opencode --version",
				}),
			);
			const result = (await res.json()) as { stdout: string; exitCode: number };
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toMatch(/empryo/i);
		},
		120000,
	);

	test("writes and reads a file", async () => {
		const res = await fetch(url("/file"));
		expect(await res.json()).toEqual({ content: "written by the worker\n" });
	}, 120000);

	test("clones a repository", async () => {
		const res = await fetch(url("/git"), {
			method: "POST",
			body: JSON.stringify({ repo: "https://github.com/octocat/Hello-World" }),
		});
		const { files } = (await res.json()) as { files: { name: string }[] };
		expect(files.map((f) => f.name)).toContain("Hello-World");
	}, 120000);

	test("keeps session cwd and env", async () => {
		const res = await fetch(url("/session"));
		expect(await res.json()).toMatchObject({
			greeting: "hello from a session",
			log: "started",
		});
	}, 120000);

	test("runs a real install + test task in the background", async () => {
		const task = [
			"rm -rf is-number",
			"git clone --depth 1 https://github.com/jonschlinkert/is-number",
			"cd is-number",
			"npm install --no-audit --no-fund",
			"npm test",
		].join(" && ");
		const started = (await (
			await fetch(url("/process/start", { cmd: task }))
		).json()) as ProcessInfo;
		expect(started.status).toBe("running");

		let proc = started;
		const deadline = Date.now() + 240000;
		while (proc.status === "running" && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 3000));
			proc = (await (
				await fetch(url("/process/list", { pid: started.id }))
			).json()) as ProcessInfo;
		}

		const logs = await (
			await fetch(url("/process/logs", { pid: started.id }))
		).text();
		expect(proc).toMatchObject({ status: "completed", exitCode: 0 });
		expect(logs).toMatch(/passing/);
	}, 300000);
});
