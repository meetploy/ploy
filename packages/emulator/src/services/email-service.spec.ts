import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initializeDatabases, type DatabaseManager } from "@/utils/sqlite.js";

import {
	createEmulatorEmailRoutes,
	getEmulatorEmail,
	listEmulatorEmails,
	relayTestReply,
	sendTestInboundEmail,
} from "./email-service.js";

let dir: string;
let manager: DatabaseManager;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ploy-email-emulator-"));
	manager = initializeDatabases(dir);
});

afterEach(() => {
	manager.close();
	rmSync(dir, { recursive: true, force: true });
});

function routes() {
	return createEmulatorEmailRoutes(manager.emulatorDb, {
		kind: "worker",
		email: {
			binding: "EMAIL",
			from: "Acme <hello@acme.ploy.email>",
			allowed_from: ["*@acme.ploy.email"],
		},
	});
}

function send(body: unknown) {
	return routes().request("http://localhost/send", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("emulator email", () => {
	it("captures worker email in the local inbox without sending it", async () => {
		const response = await send({
			to: ["jane@example.com", "john@example.com"],
			bcc: "audit@example.com",
			subject: "Your order",
			text: "Shipped",
		});
		expect(response.status).toBe(200);
		const { id } = (await response.json()) as { id: string };

		expect(listEmulatorEmails(manager.emulatorDb)).toEqual([
			expect.objectContaining({
				id,
				purpose: "worker",
				from: "Acme <hello@acme.ploy.email>",
				to: "jane@example.com, john@example.com",
				subject: "Your order",
			}),
		]);
		expect(getEmulatorEmail(manager.emulatorDb, id)).toMatchObject({
			cc: null,
			bcc: "audit@example.com",
			html: "",
			text: "Shipped",
		});
	});

	it("enforces the sender policy from ploy.yaml", async () => {
		const response = await send({
			from: "someone@other.com",
			to: "jane@example.com",
			subject: "Hi",
			text: "Hi",
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "sender_not_allowed",
		});
		expect(listEmulatorEmails(manager.emulatorDb)).toEqual([]);
	});

	it("delivers a test email to email(), whose reply lands in the inbox", async () => {
		const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
			Response.json({ success: true }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const { id, result } = await sendTestInboundEmail("http://worker", {
			from: "jane@example.com",
			to: "support@acme.ploy.email",
			subject: "Help",
			text: "Where is my order?",
		});
		vi.unstubAllGlobals();

		expect(result).toEqual({ success: true });
		const init = fetchMock.mock.calls[0]?.[1];
		expect(init?.headers).toMatchObject({
			"X-Ploy-Email-Trigger": "true",
			"X-Ploy-Email-Id": id,
			"X-Ploy-Email-From": "jane@example.com",
			"X-Ploy-Email-To": "support@acme.ploy.email",
		});
		expect(String(init?.body)).toContain("Subject: Help\r\n");

		const reply = await routes().request(
			`http://localhost/inbound/${id}/reply`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: "On its way" }),
			},
		);
		expect(reply.status).toBe(200);
		expect(listEmulatorEmails(manager.emulatorDb)[0]).toMatchObject({
			from: "support@acme.ploy.email",
			to: "jane@example.com",
			subject: "Re: Help",
		});
	});

	it("relays the forward target's reply to the original sender", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ success: true })),
		);
		const { id } = await sendTestInboundEmail("http://worker", {
			from: "jane@example.com",
			to: "support@acme.ploy.email",
			subject: "Help",
			text: "Where is my order?",
		});
		vi.unstubAllGlobals();

		const forward = await routes().request(
			`http://localhost/inbound/${id}/forward?to=me%40example.org&relay=1&tag=1`,
			{
				method: "POST",
				headers: { "Content-Type": "message/rfc822" },
				body: "Subject: Help\r\n\r\nWhere is my order?",
			},
		);
		expect(forward.status).toBe(200);
		const forwarded = getEmulatorEmail(
			manager.emulatorDb,
			listEmulatorEmails(manager.emulatorDb)[0].id,
		);
		expect(forwarded?.to).toBe("me@example.org");
		expect(forwarded?.subject).toBe("[jane@example.com] Help");
		const relayAddress = forwarded?.replyTo;
		expect(relayAddress).toMatch(
			/^support\+ploy-[0-9a-f]{20}@acme\.ploy\.email$/,
		);

		expect(
			relayTestReply(manager.emulatorDb, {
				from: "mallory@example.net",
				to: relayAddress!,
				subject: "Re: Help",
				text: "Hi",
			})?.result.success,
		).toBe(false);
		expect(
			relayTestReply(manager.emulatorDb, {
				from: "Me@Example.org",
				to: relayAddress!,
				subject: "Re: [jane@example.com] Help",
				text: "It ships today",
			})?.result,
		).toEqual({ success: true, relayed: true });
		expect(listEmulatorEmails(manager.emulatorDb)[0]).toMatchObject({
			from: "support@acme.ploy.email",
			to: "jane@example.com",
			subject: "Re: Help",
		});
		expect(
			relayTestReply(manager.emulatorDb, {
				from: "jane@example.com",
				to: "support@acme.ploy.email",
				subject: "Hi",
				text: "Hi",
			}),
		).toBeNull();
	});

	it("refuses malformed messages with a code", async () => {
		const response = await send({ to: "jane@example.com", subject: "Hi" });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "invalid_request" });
	});
});
