import { posix } from "node:path";

import { describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type {
	BoatApi,
	FileWriteRequest,
	FileWriteResponse,
} from "@boatdev/sdk";

const content = "PUBLIC-SYNTHETIC-PRIVATE-é-🌱";
function ack(request: FileWriteRequest): FileWriteResponse {
	return {
		ok: true,
		success: true,
		type: "file.written",
		path: request.path,
		encoding: request.encoding ?? "utf8",
		size: Buffer.byteLength(request.content, request.encoding ?? "utf8"),
	};
}
function fixture(
	change: (value: FileWriteResponse) => unknown = (value) => value,
) {
	const writeFile = vi.fn(
		async ({ fileWriteRequest }: { fileWriteRequest: FileWriteRequest }) =>
			change(ack(fileWriteRequest)),
	);
	const command = vi.fn(async () => ({
		stdout: "",
		stderr: "",
		success: true,
		exitCode: 0,
	}));
	const runtime = new BoatRuntime({
		api: { writeFile, command } as unknown as BoatApi,
	});
	return { runtime, writeFile, command };
}
async function operation(f: ReturnType<typeof fixture>, kind: string) {
	if (kind === "env") {
		return await f.runtime.exec("bx_PUBLIC", "PUBLIC-never-on-failure", {
			env: { TOKEN: content },
		});
	}
	return await f.runtime.writeFile(
		"bx_PUBLIC",
		kind === "ordinary"
			? "PUBLIC.txt"
			: kind === "home"
				? "/home/user/PUBLIC.txt"
				: "/tmp/PUBLIC-target",
		content,
	);
}
function runtimeAckTests() {
	for (const kind of ["ordinary", "home", "staged", "env"]) {
		test.each([
			"negative",
			"missing",
			"wrong-type",
			"wrong-path",
			"wrong-encoding",
			"encoded-size",
		])(
			`${kind} rejects %s acknowledgement once without payload/cause/next command`,
			async (variant) => {
				const f = fixture((value) =>
					variant === "negative"
						? { ...value, ok: false, success: false }
						: variant === "missing"
							? {}
							: variant === "wrong-type"
								? { ...value, type: "file.read" }
								: variant === "wrong-path"
									? { ...value, path: "/other" }
									: variant === "wrong-encoding"
										? { ...value, encoding: "base64" }
										: { ...value, size: value.size + 1 },
				);
				let failure: unknown;
				try {
					await operation(f, kind);
				} catch (error) {
					failure = error;
				}
				expect(failure).toBeInstanceOf(Error);
				expect((failure as Error).message).toBe(
					"boat writeFile failed: BOAT_FILE_WRITE_FAILED",
				);
				expect(Object.hasOwn(failure as Error, "cause")).toBe(false);
				expect(String(failure)).not.toContain(content);
				expect(f.writeFile).toHaveBeenCalledTimes(1);
				expect(f.command).toHaveBeenCalledTimes(
					kind === "ordinary" || kind === "home" ? 0 : 1,
				);
				expect(
					f.command.mock.calls.some(
						(call) =>
							JSON.stringify(call).includes(content) ||
							JSON.stringify(call).includes("PUBLIC-never-on-failure"),
					),
				).toBe(false);
			},
		);
		test(`${kind} accepts actual typed UTF8-byte acknowledgement before the expected command`, async () => {
			const f = fixture();
			await operation(f, kind);
			expect(f.writeFile).toHaveBeenCalledTimes(1);
			expect(f.command).toHaveBeenCalledTimes(
				kind === "ordinary" || kind === "home" ? 0 : 2,
			);
		});
	}
	test("provider acknowledgement getters are never invoked or retained", async () => {
		let evaluated = 0;
		const f = fixture((value) =>
			Object.defineProperty(value, "success", {
				get() {
					evaluated++;
					throw Error(content);
				},
			}),
		);
		await expect(operation(f, "ordinary")).rejects.toThrow(
			/^boat writeFile failed: BOAT_FILE_WRITE_FAILED$/,
		);
		expect(evaluated).toBe(0);
		expect(f.writeFile).toHaveBeenCalledTimes(1);
	});
	test.each(["ordinary", "home", "staged", "env"])(
		"%s accepts the provider home-relative acknowledgement",
		async (kind) => {
			const f = fixture((value) => ({
				...value,
				path: value.path.startsWith("/home/user/")
					? value.path.slice("/home/user/".length)
					: value.path,
			}));
			await operation(f, kind);
			expect(f.writeFile).toHaveBeenCalledTimes(1);
			expect(f.command).toHaveBeenCalledTimes(
				kind === "ordinary" || kind === "home" ? 0 : 2,
			);
		},
	);
	test.each(["./build-agent.cjs", ".//job.json", "/home/user/./PUBLIC.txt"])(
		"accepts the normalized provider path for a manager-resolved write: %s",
		async (path) => {
			const f = fixture((value) => ({
				...value,
				path: posix.relative(
					"/home/user",
					posix.resolve("/home/user", value.path),
				),
			}));
			await f.runtime.writeFile("bx_test", path, content);
			expect(f.writeFile).toHaveBeenCalledTimes(1);
			expect(f.command).not.toHaveBeenCalled();
		},
	);
}
describe(
	"shared BoatRuntime file API acknowledgement barrier",
	runtimeAckTests,
);
