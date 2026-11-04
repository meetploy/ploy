import { ResponseError } from "@boatdev/sdk";
import { afterEach, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";
import { createSandboxRoutes } from "../../../packages/sandbox-core/src/routes.js";

import type { SandboxManager } from "../../../packages/sandbox-core/src/manager.js";
import type { BoatApi } from "@boatdev/sdk";

const marker = "PUBLIC-SYNTHETIC-FILE-CONTENT-DO-NOT-LOG";
function fixture(overrides: Record<string, unknown> = {}) {
	const writeFile = vi.fn(
		async ({
			fileWriteRequest: request,
		}: {
			fileWriteRequest: {
				path: string;
				content: string;
				encoding?: "utf8" | "base64";
			};
		}) => ({
			ok: true,
			success: true,
			type: "file.written" as const,
			path: request.path,
			encoding: request.encoding ?? "utf8",
			size: Buffer.byteLength(request.content, request.encoding ?? "utf8"),
		}),
	);
	const command = vi
		.fn()
		.mockResolvedValue({ stdout: "", stderr: "", success: true, exitCode: 0 });
	const api = { writeFile, command, ...overrides } as unknown as BoatApi;
	return { runtime: new BoatRuntime({ api }), writeFile, command };
}
async function sanitized(operation: Promise<unknown>) {
	let observed: unknown;
	try {
		await operation;
	} catch (error) {
		observed = error;
	}
	expect(observed).toBeInstanceOf(Error);
	expect((observed as Error).message).toBe(
		"boat writeFile failed: BOAT_FILE_WRITE_FAILED",
	);
	expect(Object.hasOwn(observed as Error, "cause")).toBe(false);
	expect(String(observed)).not.toContain(marker);
	return observed as Error;
}
afterEach(() => vi.unstubAllEnvs());

test.each([
	new Error(marker),
	new Error("fixed transport message", { cause: new Error(marker) }),
	new ResponseError(
		new Response(JSON.stringify({ code: marker }), { status: 400 }),
	),
])(
	"home files API failures never retain provider text or causes: %s",
	async (error) => {
		const writeFile = vi.fn().mockRejectedValue(error);
		const f = fixture({ writeFile });
		await sanitized(
			f.runtime.writeFile(
				"bx_synthetic",
				"/home/user/.ploy-phantom-staging/fixture/0.json",
				marker,
			),
		);
		expect(writeFile).toHaveBeenCalledTimes(1);
		expect(f.command).not.toHaveBeenCalled();
	},
);
test("private env-file writes use the same lowest sanitized API boundary", async () => {
	const writeFile = vi.fn().mockRejectedValue(new Error(marker));
	const f = fixture({ writeFile });
	await sanitized(
		f.runtime.exec("bx_synthetic", "never-start", { env: { TOKEN: marker } }),
	);
	expect(f.command).toHaveBeenCalledTimes(1);
	expect(writeFile).toHaveBeenCalledTimes(1);
});
test.each(["transport", "stderr"] as const)(
	"non-home staging sanitizes %s without replaying the command",
	async (mode) => {
		const command = vi.fn().mockResolvedValueOnce({
			stdout: "",
			stderr: "",
			success: true,
			exitCode: 0,
		});
		if (mode === "transport") {
			command.mockRejectedValueOnce(new Error(marker));
		} else {
			command.mockResolvedValueOnce({
				stdout: "",
				stderr: marker,
				success: false,
				exitCode: 1,
			});
		}
		const f = fixture({ command });
		await sanitized(
			f.runtime.writeFile(
				"bx_synthetic",
				"/var/lib/phantom/fixture.json",
				marker,
			),
		);
		expect(command).toHaveBeenCalledTimes(2);
		expect(f.writeFile).toHaveBeenCalledTimes(1);
	},
);
test("unsafe staging preparation cannot export a provider echo", async () => {
	const command = vi.fn().mockRejectedValue(new Error(marker));
	const f = fixture({ command });
	await sanitized(
		f.runtime.writeFile(
			"bx_synthetic",
			"/var/lib/phantom/fixture.json",
			marker,
		),
	);
	expect(f.writeFile).not.toHaveBeenCalled();
});
test("actual files/write route cannot log payload echoes from the owned file-write boundary", async () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "PUBLIC-SYNTHETIC-AUDIT-AUTH");
	const f = fixture({
		writeFile: vi.fn().mockRejectedValue(new Error(marker)),
	});
	const logs: unknown[] = [];
	const log = (...values: unknown[]) => {
		logs.push(values);
	};
	const manager = {
		writeFile: (_scope: unknown, path: string, content: string) =>
			f.runtime.writeFile("bx_synthetic", path, content),
	} as unknown as SandboxManager;
	const app = createSandboxRoutes(manager, {
		logger: { info: log, warn: log, error: log },
	});
	const response = await app.request("/file-audit/files/write", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer PUBLIC-SYNTHETIC-AUDIT-AUTH",
		},
		body: JSON.stringify({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "file-audit",
			},
			path: "/home/user/.ploy-phantom-staging/fixture/0.json",
			content: marker,
		}),
	});
	expect(response.status).toBe(500);
	expect(await response.text()).not.toContain(marker);
	expect(JSON.stringify(logs)).not.toContain(marker);
	expect(JSON.stringify(logs)).toContain("BOAT_FILE_WRITE_FAILED");
});
async function safeRetryDiagnostic() {
	const error = new ResponseError(
		new Response(
			JSON.stringify({
				code: "sandbox_direct_failed",
				error: { details: { retryable: true }, message: marker },
				privateEcho: marker,
			}),
			{ status: 502 },
		),
	);
	const writeFile = vi.fn().mockRejectedValue(error);
	const f = fixture({ writeFile });
	let observed: unknown;
	try {
		await f.runtime.writeFile(
			"bx_synthetic",
			"/home/user/.ploy-phantom-staging/fixture/0.json",
			marker,
		);
	} catch (failure) {
		observed = failure;
	}
	expect(observed).toBeInstanceOf(Error);
	expect((observed as Error).message).toBe(
		"boat writeFile failed: HTTP 502 sandbox_direct_failed",
	);
	expect(Object.hasOwn(observed as Error, "cause")).toBe(false);
	expect(String(observed)).not.toContain(marker);
	expect(writeFile).toHaveBeenCalledTimes(3);
	expect(f.command).not.toHaveBeenCalled();
}

test(
	"retryable file errors retain only a fixed allowlisted diagnostic, never extra provider fields or cause",
	safeRetryDiagnostic,
);
