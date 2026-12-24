import { execFileSync } from "node:child_process";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { dockerAvailable, ensureImage } from "@meetploy/sandbox-core";

import { ensureEgressProxy, ensureSandboxNetwork } from "./network.js";

const { suffix, image } = vi.hoisted(() => {
	const unique = String(process.hrtime.bigint());
	vi.stubEnv("SANDBOX_EGRESS_NAME", `egress-e2e-${unique}`);
	vi.stubEnv("SANDBOX_NETWORK", `egress-e2e-net-${unique}`);
	return { suffix: unique, image: "node:22-bookworm-slim" };
});

const proxyName = `egress-e2e-${suffix}`;
const network = `egress-e2e-net-${suffix}-project`;
const upstream = `egress-e2e-up-${suffix}`;
const sandbox = `egress-e2e-sbx-${suffix}`;
const dockerReady = await dockerAvailable();

const docker = (...args: string[]) =>
	execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();

const UPSTREAM = `require("node:http").createServer((req, res) => res.end(req.url)).listen(80)`;
const REQUEST = `
const [url, proxy] = process.argv.slice(1);
const { hostname, port } = new URL(proxy);
require("node:http").get({ hostname, port, path: url, timeout: 5000 }, (res) => {
	let body = "";
	res.on("data", (chunk) => (body += chunk));
	res.on("end", () => console.log(res.statusCode, body));
});`;

describe.runIf(dockerReady)("egress proxy container", () => {
	let aiHost: string;
	let proxyUrl: string;
	const get = (url: string) =>
		docker("exec", sandbox, "node", "-e", REQUEST, url, proxyUrl);

	beforeAll(async () => {
		await ensureImage(image);
		docker("run", "-d", "--name", upstream, image, "node", "-e", UPSTREAM);
		aiHost = docker(
			"inspect",
			"-f",
			"{{.NetworkSettings.Networks.bridge.IPAddress}}",
			upstream,
		);
		vi.stubEnv("SANDBOX_AI_URL", `http://${aiHost}/ai`);
		({ proxyUrl } = await ensureSandboxNetwork({
			organizationId: "org",
			projectId: "project",
			bindingName: "Sandbox",
			externalId: "e2e",
		}));
		docker(
			"run",
			"-d",
			"--name",
			sandbox,
			"--network",
			network,
			image,
			"sleep",
			"600",
		);
	}, 120000);

	afterAll(() => {
		vi.unstubAllEnvs();
		docker("rm", "-f", sandbox, upstream, proxyName);
		docker("network", "rm", network);
	});

	test("reaches the AI path from a sandbox and nothing beside it", () => {
		expect(get(`http://${aiHost}/ai/v1/x`)).toBe("200 /ai/v1/x");
		expect(get(`http://${aiHost}/other`)).toBe("403 egress blocked");
	});

	test("a running sandbox keeps its egress when the settings change", async () => {
		const before = docker("inspect", "-f", "{{.Id}}", proxyName);
		vi.stubEnv("SANDBOX_AI_URL", `http://${aiHost}/base/ai`);
		await ensureEgressProxy();
		const after = docker("inspect", "-f", "{{.Id}}", proxyName);
		expect(after).not.toBe(before);
		expect(get(`http://${aiHost}/base/ai/x`)).toBe("200 /base/ai/x");
		expect(get(`http://${aiHost}/ai/v1/x`)).toBe("403 egress blocked");
		await ensureEgressProxy();
		expect(docker("inspect", "-f", "{{.Id}}", proxyName)).toBe(after);
	}, 60000);

	test("a new proxy that does not answer leaves the running one in place", async () => {
		const before = docker("inspect", "-f", "{{.Id}}", proxyName);
		vi.stubEnv("SANDBOX_EGRESS_PORT", "99999");
		vi.resetModules();
		const restarted = await import("./network.js");
		await expect(restarted.ensureEgressProxy()).rejects.toThrow(
			"does not answer on port 99999",
		);
		expect(docker("inspect", "-f", "{{.Id}}", proxyName)).toBe(before);
		expect(docker("ps", "-aq", "-f", `name=${proxyName}-next`)).toBe("");
		expect(get(`http://${aiHost}/base/ai/x`)).toBe("200 /base/ai/x");
	}, 60000);
});
