import { describe, expect, it, vi } from "vitest";

import { runRepositoryBroker } from "./repository-broker.js";

import type { BrokerCLIDeps, BrokerCLIOptions } from "./repository-broker.js";

function deps(result: unknown = { id: "broker", projectId: "project" }) {
	return {
		stdin: vi.fn(async () => "s".repeat(43)),
		platformToken: vi.fn(async () => "platform-token"),
		apiUrl: vi.fn(async () => "https://api.example.test"),
		request: vi.fn(
			async () => new Response(JSON.stringify(result), { status: 200 }),
		),
		output: vi.fn(),
	} satisfies BrokerCLIDeps;
}
const config: BrokerCLIOptions = {
	org: "org",
	project: "project",
	nativeClient: "org_org_app",
	serviceSecretStdin: true,
	confirm: "project",
	enabled: "false",
	publishEnabled: "false",
};
describe("repository broker CLI", () => {
	it("configures exact service project using stdin, printing no credential", async () => {
		const d = deps({
			id: "broker",
			token: "bad",
			nested: { secret: "bad", label: "s".repeat(43) },
			message: "platform-token",
		});
		await runRepositoryBroker("configure", config, d);
		const [url, init] = d.request.mock.calls[0] as unknown as [
			URL,
			RequestInit,
		];
		expect(url.pathname).toBe("/orgs/org/projects/project/repository-broker");
		expect(JSON.parse(String(init.body))).toMatchObject({
			serviceSecret: "s".repeat(43),
			nativeClientId: "org_org_app",
			enabled: false,
			publishEnabled: false,
		});
		const output = d.output.mock.calls[0][0];
		expect(output).not.toContain("s".repeat(43));
		expect(output).not.toContain("platform-token");
		expect(output).not.toContain('"secret"');
		expect(output).not.toContain('"token"');
	});
	it("requires explicit confirmation and flags before transmitting anything", async () => {
		for (const patch of [
			{ confirm: "other" },
			{ serviceSecretStdin: false },
			{ enabled: undefined },
			{ publishEnabled: undefined },
		]) {
			const d = deps();
			await expect(
				runRepositoryBroker("configure", { ...config, ...patch }, d),
			).rejects.toThrow();
			expect(d.request).not.toHaveBeenCalled();
		}
	});
	it("native owner operations never substitute platform or maintainer credentials", async () => {
		const d = deps();
		await expect(
			runRepositoryBroker("list", { broker: "broker", tenant: "tenant" }, d),
		).rejects.toThrow("--native-token-stdin");
		expect(d.platformToken).not.toHaveBeenCalled();
		expect(d.request).not.toHaveBeenCalled();
	});
	it("creates an explicit browser consent request without granting access", async () => {
		const d = deps({
			consentId: "consent",
			consentUrl:
				"https://api.example.test/repository-broker/consent/id?ticket=opaque",
			expiresAt: 1,
		});
		await runRepositoryBroker(
			"request",
			{
				broker: "broker",
				tenant: "tenant",
				permission: ["read", "publish"],
				nativeTokenStdin: true,
				ttl: 3600,
			},
			d,
		);
		const [url, init] = d.request.mock.calls[0] as unknown as [
			URL,
			RequestInit,
		];
		expect(url.pathname).toBe("/repository-broker/broker/consents");
		expect(JSON.parse(String(init.body))).toEqual({
			tenantId: "tenant",
			permissions: ["read", "publish"],
			ttlSeconds: 3600,
		});
		expect(d.platformToken).not.toHaveBeenCalled();
	});
	it("rejects invalid consent permissions and lifetime", async () => {
		for (const patch of [
			{ permission: ["all"] },
			{ ttl: 0 },
			{ ttl: 2592001 },
		]) {
			const d = deps();
			await expect(
				runRepositoryBroker(
					"request",
					{
						broker: "broker",
						tenant: "tenant",
						nativeTokenStdin: true,
						...patch,
					},
					d,
				),
			).rejects.toThrow();
			expect(d.request).not.toHaveBeenCalled();
		}
	});
	it("never echoes network errors or upstream response bodies", async () => {
		const d = deps();
		d.request.mockRejectedValue(new Error("secret bearer token"));
		await expect(runRepositoryBroker("get", config, d)).rejects.toThrow(
			"Broker request failed; credentials were not printed",
		);
		expect(d.output).not.toHaveBeenCalled();
		const e = deps();
		e.request.mockResolvedValue(new Response("secret", { status: 403 }));
		await expect(runRepositoryBroker("get", config, e)).rejects.toThrow(
			"(403)",
		);
		expect(e.output).not.toHaveBeenCalled();
	});
	it("refuses remote cleartext, embedded credentials, and redirect credential transfer", async () => {
		for (const url of [
			"http://remote.test",
			"https://user:password@api.example.test",
			"https://api.example.test/?token=bad",
		]) {
			const d = deps();
			d.apiUrl.mockResolvedValue(url);
			await expect(runRepositoryBroker("get", config, d)).rejects.toThrow(
				"HTTPS",
			);
			expect(d.request).not.toHaveBeenCalled();
		}
		const d = deps();
		await runRepositoryBroker("get", config, d);
		expect(
			(d.request.mock.calls[0] as unknown as [URL, RequestInit])[1].redirect,
		).toBe("error");
	});
	it("requires exact grant confirmation for revoke", async () => {
		const d = deps();
		await expect(
			runRepositoryBroker(
				"revoke",
				{
					broker: "broker",
					grant: "grant",
					nativeTokenStdin: true,
					confirm: "other",
					confirmation: "REVOKE",
				},
				d,
			),
		).rejects.toThrow();
		expect(d.request).not.toHaveBeenCalled();
	});
});
