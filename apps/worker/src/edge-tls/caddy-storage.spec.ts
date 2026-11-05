import { describe, expect, it } from "vitest";

import {
	latestCertificateObjects,
	parseCertificateObjectName,
} from "./caddy-storage.js";

const LE = "acme-v02.api.letsencrypt.org-directory";
const ZEROSSL = "acme.zerossl.com-v2-dv90";

describe("parseCertificateObjectName", () => {
	it("parses certificate objects", () => {
		expect(
			parseCertificateObjectName(
				`caddy/certificates/${LE}/app.example.com/app.example.com.crt`,
				"caddy",
			),
		).toEqual({
			hostname: "app.example.com",
			issuerKey: LE,
			certificateName: `caddy/certificates/${LE}/app.example.com/app.example.com.crt`,
			keyName: `caddy/certificates/${LE}/app.example.com/app.example.com.key`,
		});
	});

	it("restores wildcard hostnames", () => {
		expect(
			parseCertificateObjectName(
				`caddy/certificates/${LE}/wildcard_.meetploy.app/wildcard_.meetploy.app.crt`,
				"caddy",
			)?.hostname,
		).toBe("*.meetploy.app");
	});

	it("ignores keys, metadata, locks and other prefixes", () => {
		for (const name of [
			`caddy/certificates/${LE}/app.example.com/app.example.com.key`,
			`caddy/certificates/${LE}/app.example.com/app.example.com.json`,
			`caddy/locks/issue_cert_app.example.com.lock`,
			`other/certificates/${LE}/app.example.com/app.example.com.crt`,
			`caddy/certificates/${LE}/app.example.com/other.crt`,
		]) {
			expect(parseCertificateObjectName(name, "caddy")).toBeNull();
		}
	});
});

describe("latestCertificateObjects", () => {
	it("keeps the most recently written certificate per hostname", () => {
		const latest = latestCertificateObjects(
			[
				{
					name: `caddy/certificates/${LE}/app.example.com/app.example.com.crt`,
					generation: "1",
					updated: "2026-01-01T00:00:00Z",
				},
				{
					name: `caddy/certificates/${ZEROSSL}/app.example.com/app.example.com.crt`,
					generation: "2",
					updated: "2026-03-01T00:00:00Z",
				},
				{
					name: `caddy/certificates/${LE}/app.example.com/app.example.com.key`,
					generation: "3",
					updated: "2026-04-01T00:00:00Z",
				},
			],
			"caddy",
		);

		expect([...latest.keys()]).toEqual(["app.example.com"]);
		expect(latest.get("app.example.com")?.issuerKey).toBe(ZEROSSL);
		expect(latest.get("app.example.com")?.generation).toBe("2");
	});
});
