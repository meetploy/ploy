import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));
const secret = "fixture-secret-⚡\nsecond line\n";
const plaintext = "fixture-plaintext-sensitive";
let server: Server;
let baseUrl: string;
let reflectError = false;
let existing = false;
let writes: { method?: string; body: Record<string, unknown> }[] = [];

beforeAll(async () => {
	server = createServer((request, response) => {
		void (async () => {
			response.setHeader("Content-Type", "application/json");
			if (request.method === "GET") {
				response.end(
					JSON.stringify({
						variables: existing
							? [
									{ id: "v1", key: "TOKEN", kind: "secret", value: secret },
									{ id: "v2", key: "URL", kind: "plaintext", value: plaintext },
								]
							: [],
					}),
				);
				return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of request) {
				chunks.push(Buffer.from(chunk));
			}
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
				string,
				unknown
			>;
			writes.push({ method: request.method, body });
			if (reflectError) {
				response.statusCode = 400;
				response.end(
					JSON.stringify({
						message: "Reflected secret: " + String(body.value),
					}),
				);
				return;
			}
			response.statusCode = request.method === "POST" ? 201 : 200;
			response.end(
				JSON.stringify({
					...(request.method === "PATCH" && {
						message: "Environment variable updated successfully",
					}),
					variable: {
						id: "v1",
						key: body.key ?? "TOKEN",
						kind: body.kind,
						// The API leaves out secrets. Sent here to prove the CLI hides them.
						value: body.value,
						version: "fixture-version",
					},
				}),
			);
		})().catch(() => {
			response.statusCode = 500;
			response.end("{}");
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Missing fixture server address");
	}
	baseUrl = `http://127.0.0.1:${String(address.port)}`;
});
afterAll(async () => {
	await new Promise<void>((resolve, reject) => {
		server.close((error) => {
			if (error) {
				reject(error);
			} else {
				resolve();
			}
		});
	});
});
beforeEach(() => {
	writes = [];
	reflectError = false;
	existing = false;
});

async function run(args: string[], input = "") {
	const child = spawn(
		process.execPath,
		[cli, "api", "project", "env", ...args],
		{
			env: {
				...process.env,
				PLOY_API_URL: baseUrl,
				PLOY_API_TOKEN: "fixture-token",
				PLOY_API_KEY: "",
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += String(chunk);
	});
	child.stdin.on("error", () => {});
	child.stdin.end(input);
	const [code] = await once(child, "close");
	return { code, stdout, stderr };
}

function registerEnvironmentSecurityCases() {
	describe("built CLI root environment security", () => {
		it("reads exact UTF-8 stdin without echoing it or API response values", async () => {
			const result = await run(["set", "proj", "TOKEN", "--stdin"], secret);
			expect(result.code).toBe(0);
			expect(writes).toEqual([
				{
					method: "POST",
					body: { key: "TOKEN", value: secret, kind: "secret" },
				},
			]);
			expect(result.stdout).toContain("Created TOKEN (secret).");
			expect(result.stdout + result.stderr).not.toContain("fixture-secret");
		});
		it("updates through stdin with --plaintext", async () => {
			existing = true;
			const result = await run(
				["set", "proj", "TOKEN", "--stdin", "--plaintext"],
				secret,
			);
			expect(result.code).toBe(0);
			expect(writes).toEqual([
				{
					method: "PATCH",
					body: { value: secret, kind: "plaintext", expectedKey: "TOKEN" },
				},
			]);
			expect(result.stdout).toContain("Updated TOKEN (plaintext).");
			expect(result.stdout + result.stderr).not.toContain("fixture-secret");
		});
		it("rejects value plus stdin without printing either secret", async () => {
			const result = await run(
				["set", "proj", "TOKEN", "argument-fixture-sensitive", "--stdin"],
				secret,
			);
			expect(result.code).toBe(1);
			expect(writes).toEqual([]);
			expect(result.stderr).toContain("not both");
			expect(result.stdout + result.stderr).not.toContain(
				"argument-fixture-sensitive",
			);
			expect(result.stdout + result.stderr).not.toContain("fixture-secret");
		});
		it("rejects a missing value unless stdin is selected", async () => {
			const result = await run(["set", "proj", "TOKEN"]);
			expect(result.code).toBe(1);
			expect(writes).toEqual([]);
		});
		it.each(
			[
				["list", "proj"],
				["list", "proj", "--json"],
				["get", "proj", "TOKEN"],
				["get", "proj", "URL"],
				["get", "proj", "URL", "--json"],
			].map((args) => [args]),
		)("redacts values by default: %j", async (args) => {
			existing = true;
			const result = await run(args);
			expect(result.code).toBe(0);
			expect(result.stdout).toContain("[REDACTED]");
			expect(result.stdout + result.stderr).not.toContain("fixture-secret");
			expect(result.stdout + result.stderr).not.toContain(plaintext);
		});
		it.each(
			[
				["list", "proj", "--reveal", "--json"],
				["get", "proj", "URL", "--reveal", "--json"],
			].map((args) => [args]),
		)("requires explicit reveal for JSON values: %j", async (args) => {
			existing = true;
			const result = await run(args);
			expect(result.code).toBe(0);
			expect(result.stdout).toContain(plaintext);
		});
		it("sanitizes API errors that reflect the submitted value", async () => {
			reflectError = true;
			const result = await run(["set", "proj", "TOKEN", "--stdin"], secret);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("HTTP 400");
			expect(result.stdout + result.stderr).not.toContain("fixture-secret");
		});
		it("preserves legacy dash-prefixed argument values and metadata-only output", async () => {
			const result = await run([
				"set",
				"proj",
				"NODE_OPTIONS",
				"--max-old-space-size=6144",
				"--plaintext",
			]);
			expect(result.code).toBe(0);
			expect(writes[0].body.value).toBe("--max-old-space-size=6144");
			expect(result.stdout).toBe("Created NODE_OPTIONS (plaintext).\n");
		});
	});
	it("sanitizes parser errors instead of reflecting secret arguments", async () => {
		const result = await run([
			"set",
			"proj",
			"TOKEN",
			"argument-fixture-sensitive",
			"extra-fixture-sensitive",
		]);
		expect(result.code).toBe(1);
		expect(result.stdout + result.stderr).not.toContain(
			"argument-fixture-sensitive",
		);
		expect(result.stdout + result.stderr).not.toContain(
			"extra-fixture-sensitive",
		);
		expect(writes).toEqual([]);
	});
	it("preserves an empty stdin value", async () => {
		const result = await run(["set", "proj", "TOKEN", "--stdin"], "");
		expect(result.code).toBe(0);
		expect(writes[0].body.value).toBe("");
	});
	it("rejects oversized stdin without printing or transmitting it", async () => {
		const result = await run(
			["set", "proj", "TOKEN", "--stdin"],
			"fixture-secret-".repeat(100000),
		);
		expect(result.code).toBe(1);
		expect(writes).toEqual([]);
		expect(result.stdout + result.stderr).not.toContain("fixture-secret");
	});
	it("reveals a plaintext value only with explicit consent", async () => {
		existing = true;
		const result = await run(["get", "proj", "URL", "--reveal"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toBe(plaintext + "\n");
	});
}
registerEnvironmentSecurityCases();
