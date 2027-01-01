import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getEnv,
	listEnv,
	setEnv,
	createProjectCommand,
	removeEnv,
} from "./project.js";

const client = vi.hoisted(() => ({
	GET: vi.fn(),
	POST: vi.fn(),
	PATCH: vi.fn(),
}));
vi.mock("@/lib/api-client.js", () => ({
	getApiClient: async () => client,
	ApiClientError: class extends Error {
		public constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));
const secret = "fixture-multiline-secret\n⚡\n";
let stdout: string[];
let stderr: string[];
beforeEach(() => {
	vi.resetAllMocks();
	stdout = [];
	stderr = [];
	vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		stdout.push(args.map(String).join(" "));
	});
	vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		stderr.push(args.map(String).join(" "));
	});
	vi.spyOn(process, "exit").mockImplementation((() => {
		throw new Error("exit");
	}) as never);
	client.GET.mockResolvedValue({
		data: {
			variables: [
				{
					id: "v",
					key: "TOKEN",
					kind: "plaintext",
					value: secret,
					unexpected: secret,
				},
			],
		},
		response: { status: 200 },
	});
	client.PATCH.mockResolvedValue({
		data: { variable: { id: "v", key: "TOKEN", value: secret } },
		response: { status: 200 },
	});
});
afterEach(() => {
	vi.restoreAllMocks();
});
function stdin(stream: Readable, tty = false) {
	vi.spyOn(process, "stdin", "get").mockReturnValue(
		Object.assign(stream, { isTTY: tty }) as typeof process.stdin,
	);
}
function registerEnvironmentUnitCases() {
	it("decodes split UTF-8 chunks without trimming whitespace or newlines", async () => {
		const bytes = Buffer.from(secret);
		stdin(
			Readable.from([
				bytes.subarray(0, bytes.length - 2),
				bytes.subarray(bytes.length - 2),
			]),
		);
		await setEnv("project", "TOKEN", undefined, { stdin: true });
		expect(client.PATCH.mock.calls[0][1].body.value).toBe(secret);
		expect(stdout.join("\n") + stderr.join("\n")).not.toContain(
			"fixture-multiline-secret",
		);
	});
	it("refuses terminal stdin before reading or contacting the API", async () => {
		stdin(Readable.from([secret]), true);
		await expect(
			setEnv("project", "TOKEN", undefined, { stdin: true }),
		).rejects.toThrow("exit");
		expect(client.GET).not.toHaveBeenCalled();
		expect(stdout.join("\n") + stderr.join("\n")).not.toContain(
			"fixture-multiline-secret",
		);
	});
	it("sanitizes stream errors even when they contain the secret", async () => {
		stdin(
			Readable.from(
				(async function* () {
					yield Buffer.from("part");
					throw new Error(secret);
				})(),
			),
		);
		await expect(
			setEnv("project", "TOKEN", undefined, { stdin: true }),
		).rejects.toThrow("exit");
		expect(client.GET).not.toHaveBeenCalled();
		expect(stdout.join("\n") + stderr.join("\n")).not.toContain(
			"fixture-multiline-secret",
		);
	});
	it("rejects non-UTF-8 input rather than silently altering the value", async () => {
		stdin(Readable.from([Buffer.from([0xff])]));
		await expect(
			setEnv("project", "TOKEN", undefined, { stdin: true }),
		).rejects.toThrow("exit");
		expect(client.GET).not.toHaveBeenCalled();
	});
	it.each(["list", "get"])(
		"sanitizes reflected API errors for %s",
		async (operation) => {
			client.GET.mockResolvedValue({
				error: { message: secret },
				response: { status: 400 },
			});
			await expect(
				operation === "list"
					? listEnv("project", { json: true })
					: getEnv("project", "TOKEN", { json: true }),
			).rejects.toThrow("exit");
			expect(stderr.join("\n")).toContain("HTTP 400");
			expect(stdout.join("\n") + stderr.join("\n")).not.toContain(
				"fixture-multiline-secret",
			);
		},
	);
	it.each(["list", "get"])(
		"sanitizes network errors for %s",
		async (operation) => {
			client.GET.mockRejectedValue(new Error(secret));
			await expect(
				operation === "list"
					? listEnv("project", {})
					: getEnv("project", "TOKEN"),
			).rejects.toThrow("exit");
			expect(stdout.join("\n") + stderr.join("\n")).not.toContain(
				"fixture-multiline-secret",
			);
		},
	);
	it("redacts JSON and projects only explicit metadata fields", async () => {
		await listEnv("project", { json: true });
		expect(JSON.parse(stdout.join("\n"))).toEqual([
			{
				id: "v",
				key: "TOKEN",
				kind: "plaintext",
				version: null,
				value: "[REDACTED]",
			},
		]);
	});
	it.each(["update", "create"])(
		"prints the version returned by its own %s, not one listed",
		async (operation) => {
			const listed = {
				id: "v",
				key: operation === "update" ? "TOKEN" : "OTHER",
				kind: "secret",
				version: "someone-elses-write",
			};
			client.GET.mockResolvedValue({
				data: { variables: [listed] },
				response: { status: 200 },
			});
			const written = {
				data: {
					variable: {
						id: "v",
						key: "TOKEN",
						kind: "secret",
						version: "own-write",
						value: secret,
					},
				},
				response: { status: 200 },
			};
			client.PATCH.mockResolvedValue(written);
			client.POST.mockResolvedValue(written);
			stdin(Readable.from([Buffer.from(secret)]));
			await setEnv("project", "TOKEN", undefined, { stdin: true, json: true });
			expect(JSON.parse(stdout.join("\n"))).toEqual({
				id: "v",
				key: "TOKEN",
				kind: "secret",
				version: "own-write",
				value: "[REDACTED]",
			});
			expect(client.GET).toHaveBeenCalledTimes(1);
		},
	);
	it.each([{ json: true }, {}])(
		"fails once, without a retry, when the variable was renamed (%j)",
		async (options) => {
			client.PATCH.mockResolvedValue({
				error: { message: secret },
				response: { status: 409 },
			});
			await expect(setEnv("project", "TOKEN", secret, options)).rejects.toThrow(
				"exit",
			);
			expect(client.PATCH).toHaveBeenCalledTimes(1);
			expect(client.PATCH.mock.calls[0][1].body).toEqual({
				value: secret,
				kind: "secret",
				expectedKey: "TOKEN",
			});
			expect(client.GET).toHaveBeenCalledTimes(1);
			expect(client.POST).not.toHaveBeenCalled();
			expect(stdout).toEqual([]);
			expect(stderr.join("\n")).toContain("Nothing was written");
			expect(stderr.join("\n")).not.toContain("fixture-multiline-secret");
		},
	);
	it("reports no success when an older API wrote to a renamed variable", async () => {
		client.PATCH.mockResolvedValue({
			data: { variable: { id: "v", key: "RENAMED", value: secret } },
			response: { status: 200 },
		});
		await expect(
			setEnv("project", "TOKEN", secret, { json: true }),
		).rejects.toThrow("exit");
		expect(client.PATCH).toHaveBeenCalledTimes(1);
		expect(stdout).toEqual([]);
		expect(stderr.join("\n")).toContain("written to the renamed variable");
		expect(stderr.join("\n")).not.toContain("fixture-multiline-secret");
	});
	it("reveals only an explicitly requested API-readable value", async () => {
		await getEnv("project", "TOKEN", { json: true, reveal: true });
		expect(JSON.parse(stdout.join("\n"))).toEqual({
			id: "v",
			key: "TOKEN",
			kind: "plaintext",
			version: null,
			value: secret,
		});
	});
	it("registers the project sandbox policy and recipe commands", () => {
		const names = createProjectCommand().commands.map((command) =>
			command.name(),
		);
		expect(names).toContain("sandbox-policy");
		expect(names).toContain("sandbox-recipe");
	});
	it("sanitizes reflected errors when removing an environment variable", async () => {
		client.GET.mockResolvedValue({
			error: { message: secret },
			response: { status: 403 },
		});
		await expect(removeEnv("project", "TOKEN")).rejects.toThrow("exit");
		expect(stderr.join("\n")).toContain("HTTP 403");
		expect(stdout.join("\n") + stderr.join("\n")).not.toContain(
			"fixture-multiline-secret",
		);
	});
}
describe("environment secret handling", registerEnvironmentUnitCases);
