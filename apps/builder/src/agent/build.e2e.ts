import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	dockerAvailable,
	DockerRuntime,
	SandboxManager,
	type SandboxRecord,
} from "@meetploy/sandbox-core";

import { unpackArtifact } from "./artifact.js";

const available = await dockerAvailable();
const scope = {
	organizationId: "build-e2e",
	projectId: randomUUID(),
	externalId: "ploy-build:e2e",
	bindingName: "__ploy_build",
};
let record: SandboxRecord | null = null;
const runtime = new DockerRuntime();
const manager = new SandboxManager({
	runtime,
	defaultImage: process.env.BUILD_SANDBOX_TEST_IMAGE || "ploy-build-runtime",
	prepareLaunch: () => Promise.resolve({ env: {} }),
	store: {
		find: () => Promise.resolve(record),
		create: (_scope, init) => {
			record = {
				...init,
				id: randomUUID(),
				externalId: scope.externalId,
				status: "provisioning",
				containerId: null,
				lastActiveAt: new Date(),
			};
			return Promise.resolve(record);
		},
		update: (_id, patch) => {
			if (!record) {
				throw new Error("Missing test record");
			}
			record = { ...record, ...patch };
			return Promise.resolve(record);
		},
		touch: () => Promise.resolve(),
	},
});
let temporary: string;
let commit: string;

describe.runIf(available)("standalone build agent in Docker", () => {
	beforeAll(async () => {
		temporary = await mkdtemp(join(tmpdir(), "ploy-build-e2e-"));
		await manager.launch(scope);
		await manager.writeFile(
			scope,
			"build-agent.cjs",
			await readFile(
				new URL("../../dist/agent/build-agent.cjs", import.meta.url),
				"utf8",
			),
		);
		await manager.writeFile(
			scope,
			"fixture/package.json",
			JSON.stringify({
				name: "build-fixture",
				version: "1.0.0",
				private: true,
			}),
		);
		await manager.writeFile(
			scope,
			"fixture/package-lock.json",
			JSON.stringify({
				name: "build-fixture",
				version: "1.0.0",
				lockfileVersion: 3,
				packages: { "": { name: "build-fixture", version: "1.0.0" } },
			}),
		);
		await manager.writeFile(
			scope,
			"fixture/.tool-versions",
			"nodejs 24.13.1\n",
		);
		await manager.writeFile(
			scope,
			"fixture/.npmrc",
			"audit=false\nfund=false\n",
		);
		const init = await manager.exec(
			scope,
			"git init fixture && cd fixture && git add . && git -c user.email=test@example.invalid -c user.name=Test commit -m fixture && git rev-parse HEAD",
		);
		expect(init.exitCode).toBe(0);
		commit = init.stdout.trim().split("\n").at(-1)!;
	}, 600_000);
	afterAll(async () => {
		await manager.destroy(scope);
		if (temporary) {
			await rm(temporary, { recursive: true, force: true });
		}
	});
	test("builds cold and warm without persisting clone credentials", async () => {
		let volume: string | undefined;
		for (let run = 0; run < 2; run++) {
			await manager.launch(scope);
			const job = {
				version: 1,
				deploymentId: `fixture-${String(run)}`,
				projectId: scope.projectId,
				cloneUrl: "file:///sandbox/fixture",
				branch: "master",
				commitSha: commit,
				gitToken: "synthetic-clone-token",
				projectKind: "static",
				environmentVariables: { FIXTURE_VALUE: "expected" },
				customBuildCommand:
					'mkdir -p out .open-next/assets; printf stale > .open-next/assets/old.html; printf \'%s\' "$FIXTURE_VALUE" > out/index.html; test -z "$GIT_CONFIG_VALUE_0$PLOY_AI_TOKEN$DATABASE_URL"',
			};
			await manager.writeFile(scope, "job.json", JSON.stringify(job));
			const proc = await manager.startProcess(
				scope,
				"node build-agent.cjs job.json",
			);
			let state = await manager.peekProcess(scope, proc.id);
			const deadline = Date.now() + 120_000;
			while (state?.status === "running" && Date.now() < deadline) {
				await sleep(200);
				state = await manager.peekProcess(scope, proc.id);
			}
			expect(
				state,
				(await manager.getProcessLogs(scope, proc.id)).logs,
			).toMatchObject({ status: "completed", exitCode: 0 });
			const output = join(temporary, String(run));
			await unpackArtifact(
				await manager.download(scope, "result.pack"),
				output,
			);
			expect(await readFile(join(output, "output/index.html"), "utf8")).toBe(
				"expected",
			);
			expect(
				JSON.parse(await readFile(join(output, "result.json"), "utf8")),
			).not.toHaveProperty("assetsDir");
			expect(
				(
					await manager.exec(
						scope,
						"test ! -f job.json && ! grep -q synthetic-clone-token project/.git/config",
					)
				).exitCode,
			).toBe(0);
			if (run) {
				expect(record?.volumeName).toBe(volume);
			}
			volume = record?.volumeName;
			await manager.stop(scope);
			expect(record?.status).toBe("stopped");
		}
		await manager.destroy(scope);
		expect(record?.status).toBe("destroyed");
		await manager.launch(scope);
		expect((await manager.exec(scope, "test ! -d project/.git")).exitCode).toBe(
			0,
		);
	}, 300_000);
});
