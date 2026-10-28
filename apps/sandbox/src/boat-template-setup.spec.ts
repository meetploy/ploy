import { ResponseError } from "@boatdev/sdk";
import { expect, test, vi } from "vitest";

import {
	templateToolVersions,
	waitForTemplateSetup,
} from "./boat-template-setup.js";

import type { CommandStatusResponse } from "@boatdev/sdk";

const complete: CommandStatusResponse = {
	ok: true,
	type: "command.status",
	success: true,
	processId: 1,
	status: "exited",
	running: false,
	exitCode: 0,
	stdout: "",
	stderr: "",
};

test("retries transient status failures without restarting setup", async () => {
	const read = vi
		.fn<() => Promise<CommandStatusResponse>>()
		.mockRejectedValueOnce(
			new ResponseError(new Response(null, { status: 502 })),
		)
		.mockResolvedValueOnce({ ...complete, running: true, status: "running" })
		.mockResolvedValue(complete);
	await waitForTemplateSetup(read, { intervalMs: 0 });
	expect(read).toHaveBeenCalledTimes(3);
});

test("bounds repeated transient failures and refuses lost processes", async () => {
	const error = new ResponseError(new Response(null, { status: 503 }));
	const read = vi
		.fn<() => Promise<CommandStatusResponse>>()
		.mockRejectedValue(error);
	await expect(waitForTemplateSetup(read, { intervalMs: 0 })).rejects.toBe(
		error,
	);
	expect(read).toHaveBeenCalledTimes(13);
	await expect(
		waitForTemplateSetup(() =>
			Promise.resolve({ ...complete, status: "lost" }),
		),
	).rejects.toThrow("lost");
});

test("reports bounded setup errors and stops at the deadline", async () => {
	await expect(
		waitForTemplateSetup(() =>
			Promise.resolve({ ...complete, exitCode: 1, stderr: "failure" }),
		),
	).rejects.toThrow("failure");
	const read = vi.fn<() => Promise<CommandStatusResponse>>();
	await expect(waitForTemplateSetup(read, { timeoutMs: 0 })).rejects.toThrow(
		"timed out",
	);
	expect(read).not.toHaveBeenCalled();
});

test("the build template preinstalls package managers but not extra Node.js versions", () => {
	const list = templateToolVersions(
		"# Node 24.x\nnodejs 24.13.0\nnodejs 22.22.0\n\npnpm 10.29.2\nyarn 1.22.22\nnpm 11.9.0\n",
	);
	expect(list).not.toMatch(/nodejs/);
	expect(list).toContain("pnpm 10.29.2");
	expect(list).toContain("yarn 1.22.22");
	expect(list).toContain("npm 11.9.0");
});
