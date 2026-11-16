import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { defineBinaryFileTests } from "./binary-files.e2e-helper.js";

const EMULATOR_PORT = 18789;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("fs-simple emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

	async function startEmulator(): Promise<void> {
		await new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

			// Clean up any existing .ploy data
			rm(join(projectDir, ".ploy"), { recursive: true, force: true }).catch(
				() => {},
			);

			emulatorProcess = spawn(
				"pnpm",
				[
					"run",
					"dev:test",
					"--",
					"--port",
					String(EMULATOR_PORT),
					"--no-watch",
				],
				{
					cwd: projectDir,
					stdio: ["pipe", "pipe", "pipe"],
					env: { ...process.env },
				},
			);

			let started = false;
			let stdoutData = "";
			let stderrData = "";

			emulatorProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				stdoutData += output;
				process.stdout.write(`[emulator stdout] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => {
						resolve(undefined);
					}, 500);
				}
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				process.stderr.write(`[emulator stderr] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => {
						resolve(undefined);
					}, 500);
				}
			});

			emulatorProcess.on("error", (err) => {
				if (!started) {
					reject(err);
				}
			});

			emulatorProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					console.error(`Emulator exited with code ${code}`);
					console.error(`stdout: ${stdoutData}`);
					console.error(`stderr: ${stderrData}`);
					reject(new Error(`Emulator exited with code ${code}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("Emulator failed to start within 30 seconds"));
				}
			}, 30000);
		});
	}

	function stopEmulator(): void {
		if (emulatorProcess) {
			emulatorProcess.kill("SIGTERM");
			emulatorProcess = null;
		}
	}

	beforeAll(async () => {
		await startEmulator();
	}, 60000);

	afterAll(() => {
		stopEmulator();
	});

	defineBinaryFileTests(() => EMULATOR_URL);

	test("returns usage info on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/plain");

		const text = await response.text();
		expect(text).toContain("FS Storage Worker");
		expect(text).toContain("PUT a file");
		expect(text).toContain("GET a file");
	});

	test("put a file and get it back", async () => {
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "greeting.txt",
				value: "hello world",
				contentType: "text/plain",
			}),
		});
		expect(putResponse.status).toBe(200);

		const putData = (await putResponse.json()) as { success: boolean };
		expect(putData.success).toBe(true);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=greeting.txt`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/plain");

		const body = await getResponse.text();
		expect(body).toBe("hello world");
	});

	test("get non-existent key returns 404", async () => {
		const response = await fetch(`${EMULATOR_URL}/get?key=nonexistent`);
		expect(response.status).toBe(404);
	});

	test("delete a file and verify it is gone", async () => {
		// Put a file
		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "to-delete.txt",
				value: "temporary",
				contentType: "text/plain",
			}),
		});

		// Verify it exists
		let getResponse = await fetch(`${EMULATOR_URL}/get?key=to-delete.txt`);
		expect(getResponse.status).toBe(200);
		const body = await getResponse.text();
		expect(body).toBe("temporary");

		// Delete it
		const deleteResponse = await fetch(`${EMULATOR_URL}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "to-delete.txt" }),
		});
		expect(deleteResponse.status).toBe(200);

		// Verify it's gone
		getResponse = await fetch(`${EMULATOR_URL}/get?key=to-delete.txt`);
		expect(getResponse.status).toBe(404);
	});

	test("put multiple files and list them all", async () => {
		// Put multiple files
		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "docs/readme.md",
				value: "# README",
				contentType: "text/markdown",
			}),
		});

		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "docs/guide.md",
				value: "# Guide",
				contentType: "text/markdown",
			}),
		});

		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "images/logo.png",
				value: "fake-png-data",
				contentType: "image/png",
			}),
		});

		const listResponse = await fetch(`${EMULATOR_URL}/list`);
		expect(listResponse.status).toBe(200);

		const listData = (await listResponse.json()) as {
			keys: Array<{ key: string; size: number; contentType: string }>;
		};
		expect(listData.keys).toBeDefined();
		expect(listData.keys.length).toBeGreaterThanOrEqual(3);

		const keys = listData.keys.map((k) => k.key);
		expect(keys).toContain("docs/readme.md");
		expect(keys).toContain("docs/guide.md");
		expect(keys).toContain("images/logo.png");
	});

	test("list with prefix filter", async () => {
		const listResponse = await fetch(`${EMULATOR_URL}/list?prefix=docs/`);
		expect(listResponse.status).toBe(200);

		const listData = (await listResponse.json()) as {
			keys: Array<{ key: string; size: number; contentType: string }>;
		};
		expect(listData.keys).toBeDefined();
		expect(listData.keys.length).toBeGreaterThanOrEqual(2);

		const keys = listData.keys.map((k) => k.key);
		expect(keys).toContain("docs/readme.md");
		expect(keys).toContain("docs/guide.md");
		expect(keys).not.toContain("images/logo.png");
	});

	test("overwrite a file and verify updated content", async () => {
		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "counter.txt",
				value: "1",
				contentType: "text/plain",
			}),
		});

		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "counter.txt",
				value: "2",
				contentType: "text/plain",
			}),
		});

		const response = await fetch(`${EMULATOR_URL}/get?key=counter.txt`);
		expect(response.status).toBe(200);

		const body = await response.text();
		expect(body).toBe("2");
	});

	test("put and get .txt file", async () => {
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "hello.txt",
				value: "Hello, world!",
				contentType: "text/plain",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=hello.txt`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/plain");
		expect(await getResponse.text()).toBe("Hello, world!");
	});

	test("put and get .html file", async () => {
		const html = "<html><body><h1>Hello</h1></body></html>";
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "page.html",
				value: html,
				contentType: "text/html",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=page.html`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/html");
		expect(await getResponse.text()).toBe(html);
	});

	test("put and get .json file", async () => {
		const json = '{"name": "ploy", "version": 1}';
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "data.json",
				value: json,
				contentType: "application/json",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=data.json`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain(
			"application/json",
		);
		expect(await getResponse.text()).toBe(json);
	});

	test("put and get .css file", async () => {
		const css = "body { color: red; }";
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "styles.css",
				value: css,
				contentType: "text/css",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=styles.css`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/css");
		expect(await getResponse.text()).toBe(css);
	});

	test("put and get .js file", async () => {
		const js = 'console.log("hello");';
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "script.js",
				value: js,
				contentType: "application/javascript",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=script.js`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain(
			"application/javascript",
		);
		expect(await getResponse.text()).toBe(js);
	});

	test("put and get .xml file", async () => {
		const xml = '<?xml version="1.0"?><root><item>test</item></root>';
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "data.xml",
				value: xml,
				contentType: "application/xml",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=data.xml`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain(
			"application/xml",
		);
		expect(await getResponse.text()).toBe(xml);
	});

	test("put and get .svg file", async () => {
		const svg =
			'<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>';
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "icon.svg",
				value: svg,
				contentType: "image/svg+xml",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=icon.svg`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("image/svg+xml");
		expect(await getResponse.text()).toBe(svg);
	});

	test("put and get .png file (base64)", async () => {
		// 1x1 red pixel PNG in base64
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "image.png",
				value: base64Png,
				contentType: "image/png",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=image.png`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("image/png");
		expect(await getResponse.text()).toBe(base64Png);
	});

	test("put and get extensionless file", async () => {
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "LICENSE",
				value: "MIT License",
				contentType: "text/plain",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=LICENSE`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/plain");
		expect(await getResponse.text()).toBe("MIT License");
	});

	test("put and get .csv file", async () => {
		const csv = "name,age\nAlice,30\nBob,25";
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "data.csv",
				value: csv,
				contentType: "text/csv",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=data.csv`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/csv");
		expect(await getResponse.text()).toBe(csv);
	});

	test("put and get .yaml file", async () => {
		const yaml = "name: ploy\nversion: 1";
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "config.yaml",
				value: yaml,
				contentType: "text/yaml",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=config.yaml`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/yaml");
		expect(await getResponse.text()).toBe(yaml);
	});

	test("put file without contentType defaults to octet-stream", async () => {
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "mystery-file",
				value: "some bytes",
			}),
		});
		expect(putResponse.status).toBe(200);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=mystery-file`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain(
			"application/octet-stream",
		);
		expect(await getResponse.text()).toBe("some bytes");
	});
});
