import { ResponseError } from "@boatdev/sdk";
import { expect, test, vi } from "vitest";

import { waitForTemplateSetup } from "./boat-template-setup.js";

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
