import { spawn } from "node:child_process";
import { cp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

/*
 * Ploy Auth in a Next.js app under `ploy dev`, as a developer meets it: only
 * the app's own address is used, and next.config does nothing but call
 * initPloyForDev(). Each project is a copy of this example with its own
 * ploy.yaml, so several can run at once.
 */

const EXAMPLE_DIR = import.meta.dirname;
const PLOY = "node_modules/@meetploy/cli/dist/index.js";
const NEXT = "node_modules/next/dist/bin/next";
const PASSWORD = "correct horse battery";

interface Project {
	dir: string;
	/** Where the developer opens the app. */
	url: string;
	dashboardUrl: string;
	stop: () => Promise<void>;
}

const running = new Set<Project>();
const directories = new Set<string>();

async function createProject(
	name: string,
	files: Record<string, string>,
): Promise<string> {
	// Next to the example, so the paths in next.config.mjs stay right.
	const dir = join(EXAMPLE_DIR, "..", `.nextjs-auth-${name}`);
	directories.add(dir);
	await rm(dir, { recursive: true, force: true });
	await mkdir(dir);
	await Promise.all(
		["app", "env.d.ts", "next.config.mjs", "tsconfig.json"].map(
			async (entry) =>
				await cp(join(EXAMPLE_DIR, entry), join(dir, entry), {
					recursive: true,
				}),
		),
	);
	await symlink(join(EXAMPLE_DIR, "node_modules"), join(dir, "node_modules"));
	// Under a name of its own: turbo refuses two packages with the same one.
	const packageJson = JSON.stringify({
		name: `nextjs-auth-${name}`,
		private: true,
		type: "module",
	});
	for (const [file, content] of Object.entries({
		"package.json": packageJson,
		...files,
	})) {
		await writeFile(join(dir, file), content);
	}
	return dir;
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function run(
	dir: string,
	command: string[],
	port: number,
	dashboardPort: number,
	env: Record<string, string>,
): Promise<Project> {
	const child = spawn(process.execPath, command, {
		cwd: dir,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env },
	});
	let output = "";
	child.stdout.on("data", (data: Buffer) => (output += data.toString()));
	child.stderr.on("data", (data: Buffer) => (output += data.toString()));
	const exited = new Promise<void>((resolve) =>
		child.once("exit", () => {
			resolve();
		}),
	);
	const kill = (signal: NodeJS.Signals) => {
		try {
			process.kill(-(child.pid ?? 0), signal);
		} catch {
			// The process group is already gone.
		}
	};
	const project: Project = {
		dir,
		url: `http://localhost:${String(port)}`,
		dashboardUrl: `http://localhost:${String(dashboardPort)}`,
		stop: async () => {
			running.delete(project);
			kill("SIGTERM");
			await Promise.race([
				exited,
				new Promise((resolve) => setTimeout(resolve, 5000)),
			]);
			kill("SIGKILL");
		},
	};
	running.add(project);
	const deadline = Date.now() + 90000;
	while (true) {
		const status = await fetch(`${project.url}/api/protected`).then(
			(response) => response.status,
			() => null,
		);
		if (status === 401) {
			break;
		}
		if (child.exitCode !== null || Date.now() > deadline) {
			await project.stop();
			throw new Error(`The app did not start (${String(status)}):\n${output}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return project;
}

async function ployDev(dir: string, ...args: string[]): Promise<Project> {
	const port = await freePort();
	const dashboardPort = await freePort();
	return await run(
		dir,
		[
			PLOY,
			"dev",
			"--port",
			String(port),
			"--dashboard-port",
			String(dashboardPort),
			...args,
		],
		port,
		dashboardPort,
		{ NODE_ENV: "development" },
	);
}

/** One browser at the app's address: it sends its Origin and keeps cookies. */
function openBrowser({ url }: Project) {
	const jar = new Map<string, string>();
	return async (path: string, body?: object): Promise<Response> => {
		const response = await fetch(new URL(path, url), {
			method: body ? "POST" : "GET",
			redirect: "manual",
			headers: {
				Cookie: [...jar].map((pair) => pair.join("=")).join("; "),
				...(body ? { Origin: url, "Content-Type": "application/json" } : {}),
			},
			body: body && JSON.stringify(body),
		});
		for (const cookie of response.headers.getSetCookie()) {
			expect(cookie).not.toMatch(/;\s*Domain=/i);
			const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
			if (name && value) {
				jar.set(name, value);
			} else if (name) {
				jar.delete(name);
			}
		}
		return response;
	};
}

/** Signs in, opens the protected parts, signs out and is refused again. */
async function expectSignInAndOut(project: Project, email: string) {
	const visit = openBrowser(project);

	// The account page sends a visitor to the sign-in page of the same address.
	const refused = await visit("/account");
	expect(refused.status).toBe(307);
	const signInPage = new URL(
		refused.headers.get("Location") ?? "",
		project.url,
	);
	expect(signInPage.origin).toBe(project.url);
	expect(signInPage.pathname).toBe("/_ploy/auth/sign-in");
	const page = await visit(signInPage.href);
	expect(page.status).toBe(200);
	expect(page.headers.get("Content-Type")).toContain("text/html");

	const account = { email, password: PASSWORD };
	expect((await visit("/_ploy/auth/signin", account)).status).toBe(200);
	expect((await visit("/account")).status).toBe(200);
	const data = await visit("/api/protected");
	expect(data.status).toBe(200);
	expect(await data.json()).toMatchObject({ user: { email } });

	expect((await visit("/_ploy/auth/signout", {})).status).toBe(200);
	expect((await visit("/api/protected")).status).toBe(401);
	expect((await visit("/account")).status).toBe(307);
}

async function readConfig(project: Project): Promise<unknown> {
	const response = await fetch(`${project.url}/_ploy/auth/config`);
	expect(response.status).toBe(200);
	return await response.json();
}

describe("nextjs-auth under ploy dev", () => {
	let block: Project;
	let oneLine: Project;

	beforeAll(async () => {
		const blockDir = await createProject("block", {
			"ploy.yaml": [
				"kind: nextjs",
				"auth:",
				"  binding: AUTH_DB",
				"  allow_signups: false",
				"",
			].join("\n"),
		});
		const oneLineDir = await createProject("one-line", {
			"ploy.yaml": [
				'kind: "nextjs"',
				"auth: { binding: 'AUTH_DB', require_email_verification: false } # users",
				"",
			].join("\n"),
		});
		[block, oneLine] = await Promise.all([
			ployDev(blockDir),
			ployDev(oneLineDir),
		]);
	}, 120000);

	afterAll(async () => {
		await Promise.all([...running].map(async ({ stop }) => await stop()));
		await Promise.all(
			[...directories].map(
				async (dir) => await rm(dir, { recursive: true, force: true }),
			),
		);
	}, 30000);

	test("auth on one line: sign up, sign in, sign out", async () => {
		expect(await readConfig(oneLine)).toMatchObject({
			allowSignups: true,
			emailVerificationRequired: false,
		});
		const visit = openBrowser(oneLine);
		const signup = await visit("/_ploy/auth/signup", {
			email: "one@example.com",
			password: PASSWORD,
		});
		expect(signup.status).toBe(200);
		expect((await visit("/api/protected")).status).toBe(200);
		await expectSignInAndOut(oneLine, "one@example.com");
	});

	test("allow_signups: false refuses until the local dashboard opens it", async () => {
		expect(await readConfig(block)).toMatchObject({
			allowSignups: false,
			emailVerificationRequired: true,
		});
		const account = { email: "block@example.com", password: PASSWORD };
		const refused = await openBrowser(block)("/_ploy/auth/signup", account);
		expect(refused.status).toBe(403);

		const saved = await fetch(`${block.dashboardUrl}/api/auth/settings`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				allowSignups: true,
				requireEmailVerification: false,
			}),
		});
		expect(saved.status).toBe(200);
		const signup = await openBrowser(block)("/_ploy/auth/signup", account);
		expect(signup.status).toBe(200);

		// ploy.yaml still says false, but it only counted the first time. The
		// next run also gets another port.
		await block.stop();
		const before = block.url;
		block = await ployDev(block.dir);
		expect(block.url).not.toBe(before);
		expect(await readConfig(block)).toMatchObject({
			allowSignups: true,
			emailVerificationRequired: false,
		});
		await expectSignInAndOut(block, account.email);
	}, 120000);

	test("ploy dev -c with extends", async () => {
		const dir = await createProject("extends", {
			// Without auth, so reading this file instead would show.
			"ploy.yaml": "kind: nextjs\n",
			"ploy.auth.yaml": [
				"kind: nextjs",
				"auth: # one place for every variant",
				"  binding: AUTH_DB",
				"  allow_signups: false",
				"  require_email_verification: false",
				"",
			].join("\n"),
			"ploy.preview.yaml": 'extends: "./ploy.auth.yaml" # everything\n',
		});
		const project = await ployDev(dir, "-c", "ploy.preview.yaml");
		expect(await readConfig(project)).toMatchObject({
			allowSignups: false,
			emailVerificationRequired: false,
		});
		expect((await openBrowser(project)("/account")).status).toBe(307);
		await project.stop();
	}, 120000);

	test("a production build has no /_ploy/auth of its own", async () => {
		const dir = await createProject("production", {
			"ploy.yaml": "kind: nextjs\nauth:\n  binding: AUTH_DB\n",
		});
		// The worst case: both the build and the server see the variable that
		// `ploy dev` sets, with a live emulator behind it.
		const env = {
			NODE_ENV: "production",
			PLOY_MOCK_SERVER_URL: oneLine.dashboardUrl,
		};
		const build = spawn(process.execPath, [NEXT, "build"], {
			cwd: dir,
			env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env },
		});
		let output = "";
		build.stdout.on("data", (data: Buffer) => (output += data.toString()));
		build.stderr.on("data", (data: Buffer) => (output += data.toString()));
		const code = await new Promise((resolve) => build.once("close", resolve));
		expect(code, output).toBe(0);

		const port = await freePort();
		const project = await run(
			dir,
			[NEXT, "start", "--port", String(port)],
			port,
			0,
			env,
		);
		for (const path of ["config", "sign-in", "me"]) {
			const response = await fetch(`${project.url}/_ploy/auth/${path}`);
			expect(response.status).toBe(404);
		}
		await project.stop();
	}, 240000);
});
