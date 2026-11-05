import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	isNativeRedirectAllowed,
	parseNativeClients,
	parseNativeScope,
	pkceChallenge,
} from "./native-oauth-policy.js";

import type { NativeClient } from "./native-oauth-policy.js";

const client: NativeClient = {
	clientId: "suneiro-desktop",
	redirectUris: [
		"http://127.0.0.1/callback",
		"https://native.example/callback",
	],
	scopes: ["openid", "profile", "email", "phantom"],
};

describe("native OAuth policy", () => {
	it("is opt-in and rejects malformed or duplicate registrations", () => {
		expect(parseNativeClients(undefined)).toEqual([]);
		expect(parseNativeClients(JSON.stringify([client]))).toEqual([client]);
		for (const input of [
			"{}",
			"invalid",
			JSON.stringify([client, client]),
			JSON.stringify([
				{ ...client, redirectUris: ["http://evil.example/callback"] },
			]),
		]) {
			expect(() => parseNativeClients(input)).toThrow();
		}
	});

	it("allows canonical dynamic IPv4 loopback ports and exact HTTPS redirects", () => {
		for (const uri of [
			"http://127.0.0.1:49152/callback",
			"http://127.0.0.1:80/callback",
			"https://native.example/callback",
		]) {
			expect(isNativeRedirectAllowed(client, uri)).toBe(true);
		}
	});

	it.each([
		"http://localhost:49152/callback",
		"http://127.1:49152/callback",
		"http://2130706433:49152/callback",
		"http://127.0.0.1.evil:49152/callback",
		"http://127.0.0.1:0/callback",
		"http://127.0.0.1:65536/callback",
		"http://127.0.0.1/callback",
		"http://127.0.0.1:049152/callback",
		"http://user@127.0.0.1:49152/callback",
		"http://127.0.0.1:49152/other",
		"http://127.0.0.1:49152/callback?next=evil",
		"http://127.0.0.1:49152/callback#fragment",
		"http://127.0.0.1:49152/a/../callback",
		"http://127.0.0.1:49152/%63allback",
		"https://native.example/callback/",
		"https://native.example/callback?x=1",
		"https://native.example:444/callback",
		"javascript:alert(1)",
	])("rejects redirect confusion: %s", (uri) => {
		expect(isNativeRedirectAllowed(client, uri)).toBe(false);
	});

	it("requires openid, rejects unknown scopes and canonicalizes whitespace", () => {
		expect(parseNativeScope(client, "openid  profile email phantom")).toBe(
			"openid profile email phantom",
		);
		expect(parseNativeScope(client, "openid openid")).toBe("openid");
		expect(parseNativeScope(client, "phantom")).toBeNull();
		expect(parseNativeScope(client, "openid admin")).toBeNull();
	});

	it("implements RFC 7636 S256 without accepting short/plain verifiers", () => {
		const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
		expect(pkceChallenge(verifier)).toBe(
			"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		);
		expect(pkceChallenge("a".repeat(128))).toBe(
			createHash("sha256").update("a".repeat(128)).digest("base64url"),
		);
		expect(pkceChallenge("short")).toBeNull();
		expect(pkceChallenge("!".repeat(43))).toBeNull();
	});
});

it("supports arbitrary registered app scopes without coupling to downstream products", () => {
	const generic = {
		...client,
		scopes: ["openid", "sandbox:execute", "custom-api/read"],
	};
	expect(parseNativeClients(JSON.stringify([generic]))).toEqual([generic]);
	expect(parseNativeScope(generic, "openid sandbox:execute")).toBe(
		"openid sandbox:execute",
	);
	expect(parseNativeScope(generic, "openid phantom")).toBeNull();
	for (const invalid of [
		"two scopes",
		"line\nbreak",
		'double"quote',
		"back\\slash",
		"unicode-☃",
		"a".repeat(129),
	]) {
		expect(() =>
			parseNativeClients(
				JSON.stringify([{ ...generic, scopes: ["openid", invalid] }]),
			),
		).toThrow();
	}
});
