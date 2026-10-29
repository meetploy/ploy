import { randomUUID } from "node:crypto";

import { Hono } from "hono";

import { log } from "@/utils/logger.js";

import { parseWorkerEmail, WorkerEmailError } from "@meetploy/shared";

import type { PloyConfig } from "@/config/ploy-config.js";
import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { WorkerEmailSenderPolicy } from "@meetploy/shared";
import type { Context } from "hono";

/** `email.inbox` addresses only receive, like in production. */
const INBOX_EMAIL_DOMAIN = "in.ploy.email";

function isInboxAddress(address: string): boolean {
	return address.toLowerCase().endsWith(`@${INBOX_EMAIL_DOMAIN}`);
}

function inboxRefused(c: Context, action: string): Response {
	return c.json(
		{
			code: "invalid_sender",
			message: `Email received at an inbox address cannot be ${action}. Receive at an address on your ploy.email or custom domain to send from it.`,
		},
		400,
	);
}

const MAX_EMULATOR_EMAILS = 200;

export type EmulatorEmailPurpose = "auth" | "worker";

export interface EmulatorEmailSummary {
	id: string;
	createdAt: string;
	purpose: EmulatorEmailPurpose;
	from: string | null;
	/** Comma-separated recipients. */
	to: string;
	subject: string;
}

export interface EmulatorEmail extends EmulatorEmailSummary {
	cc: string | null;
	bcc: string | null;
	html: string;
	text: string;
}

interface EmulatorEmailRow {
	id: string;
	created_at: string;
	purpose: string;
	from_address: string | null;
	to_address: string;
	cc_address: string | null;
	bcc_address: string | null;
	subject: string;
	html: string;
	text: string;
}

export interface CapturedEmail {
	purpose: EmulatorEmailPurpose;
	from: string | null;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	html: string;
	text: string;
}

function joinAddresses(addresses: string[] | undefined): string | null {
	return addresses?.length ? addresses.join(", ") : null;
}

/**
 * Stores an email in the emulator's local inbox, shown in the dev dashboard,
 * instead of sending it. Keeps the newest {@link MAX_EMULATOR_EMAILS}.
 */
export function captureEmulatorEmail(
	db: SqliteDatabase,
	email: CapturedEmail,
): string {
	const id = randomUUID();
	db.prepare(
		"INSERT INTO auth_emails (id, created_at, purpose, from_address, to_address, cc_address, bcc_address, subject, html, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	).run(
		id,
		new Date().toISOString(),
		email.purpose,
		email.from,
		email.to.join(", "),
		joinAddresses(email.cc),
		joinAddresses(email.bcc),
		email.subject,
		email.html,
		email.text,
	);
	db.prepare(
		"DELETE FROM auth_emails WHERE id NOT IN (SELECT id FROM auth_emails ORDER BY created_at DESC LIMIT ?)",
	).run(MAX_EMULATOR_EMAILS);
	return id;
}

function summary(
	row: Pick<
		EmulatorEmailRow,
		"id" | "created_at" | "purpose" | "from_address" | "to_address" | "subject"
	>,
) {
	return {
		id: row.id,
		createdAt: row.created_at,
		purpose: row.purpose === "worker" ? "worker" : "auth",
		from: row.from_address,
		to: row.to_address,
		subject: row.subject,
	} satisfies EmulatorEmailSummary;
}

export function listEmulatorEmails(db: SqliteDatabase): EmulatorEmailSummary[] {
	const rows = db
		.prepare(
			"SELECT id, created_at, purpose, from_address, to_address, subject FROM auth_emails ORDER BY created_at DESC",
		)
		.all() as Pick<
		EmulatorEmailRow,
		"id" | "created_at" | "purpose" | "from_address" | "to_address" | "subject"
	>[];
	return rows.map(summary);
}

export function getEmulatorEmail(
	db: SqliteDatabase,
	id: string,
): EmulatorEmail | null {
	const row = db.prepare("SELECT * FROM auth_emails WHERE id = ?").get(id) as
		| EmulatorEmailRow
		| undefined;
	return row
		? {
				...summary(row),
				cc: row.cc_address,
				bcc: row.bcc_address,
				html: row.html,
				text: row.text,
			}
		: null;
}

export function clearEmulatorEmails(db: SqliteDatabase): void {
	db.prepare("DELETE FROM auth_emails").run();
}

/**
 * Ploy Email for `ploy dev`: `env.EMAIL.send()` is validated like in
 * production (sender policy, recipients, headers) and the email lands in the
 * local inbox. Nothing is sent.
 */
export function createEmulatorEmailRoutes(
	db: SqliteDatabase,
	config: PloyConfig,
) {
	const app = new Hono();
	const policy = {
		defaultFrom: config.email?.from ?? null,
		allowedFrom: config.email?.allowed_from ?? [],
		receive: config.email?.receive ?? [],
	};

	function capture(
		c: Context,
		body: unknown,
		emailPolicy: WorkerEmailSenderPolicy,
	): Response {
		let email;
		try {
			email = parseWorkerEmail(body, emailPolicy);
		} catch (error) {
			if (error instanceof WorkerEmailError) {
				return c.json(
					{ code: error.code, message: error.message },
					error.code === "sender_not_allowed" ? 403 : 400,
				);
			}
			throw error;
		}
		const id = captureEmulatorEmail(db, {
			purpose: "worker",
			from: email.from.name
				? `${email.from.name} <${email.from.address}>`
				: email.from.address,
			to: email.to,
			cc: email.cc,
			bcc: email.bcc,
			subject: email.subject,
			html: email.html,
			text: email.text,
		});
		log(
			`Worker email from ${email.from.address} to ${[...email.to, ...email.cc, ...email.bcc].join(", ")}: ${email.subject}`,
		);
		return c.json({ id, messageId: `<${id}@localhost>` });
	}

	app.post("/send", async (c) => {
		return capture(c, await c.req.json().catch(() => null), policy);
	});

	app.post("/inbound/:id/reply", async (c) => {
		const inbound = testInbound.get(c.req.param("id"));
		if (!inbound) {
			return c.json({ message: "Received email not found" }, 404);
		}
		if (isInboxAddress(inbound.to)) {
			return inboxRefused(c, "replied to");
		}
		const options: unknown = await c.req.json().catch(() => null);
		const subject = /^re:/i.test(inbound.subject)
			? inbound.subject
			: `Re: ${inbound.subject}`;
		return capture(
			c,
			{
				subject,
				...(typeof options === "object" && options !== null ? options : {}),
				from: inbound.to,
				to: inbound.from,
				headers: {
					"In-Reply-To": inbound.messageId,
					References: inbound.messageId,
				},
			},
			{ defaultFrom: null, allowedFrom: [], receive: [] },
		);
	});

	app.post("/inbound/:id/forward", async (c) => {
		const inbound = testInbound.get(c.req.param("id"));
		if (!inbound) {
			return c.json({ message: "Received email not found" }, 404);
		}
		if (isInboxAddress(inbound.to)) {
			return inboxRefused(c, "forwarded");
		}
		const raw = await c.req.text();
		const rcptTo = c.req.query("to") ?? "";
		const text = raw.slice(raw.search(/\r?\n\r?\n/) + 1).trim();
		return capture(
			c,
			{
				from: `${inbound.from} via Ploy <${inbound.to}>`,
				to: rcptTo,
				replyTo: inbound.from,
				subject: inbound.subject,
				text: text || "(empty message)",
			},
			{ defaultFrom: null, allowedFrom: [], receive: [] },
		);
	});

	return app;
}

interface TestInboundEmail {
	from: string;
	to: string;
	subject: string;
	messageId: string;
}

/** Test emails sent from the dev dashboard, so reply() and forward() work. */
const testInbound = new Map<string, TestInboundEmail>();
const MAX_TEST_INBOUND = 100;

/** A minimal plain-text MIME message. */
export function buildTestEmail(
	input: Omit<TestInboundEmail, "messageId"> & { text: string },
	messageId: string,
): string {
	const line = (value: string) => value.replace(/[\r\n]+/g, " ");
	return [
		`From: ${line(input.from)}`,
		`To: ${line(input.to)}`,
		`Subject: ${line(input.subject)}`,
		`Message-ID: ${messageId}`,
		`Date: ${new Date().toUTCString()}`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		input.text.replace(/\r?\n/g, "\r\n"),
	].join("\r\n");
}

/**
 * Delivers a test email to the local worker's `email()` handler the way the
 * platform does in production, without any mail server.
 */
export async function sendTestInboundEmail(
	workerUrl: string,
	input: Omit<TestInboundEmail, "messageId"> & { text: string },
): Promise<{ id: string; status: number; result: unknown }> {
	const id = randomUUID();
	const messageId = `<${id}@ploy.dev>`;
	testInbound.set(id, { ...input, messageId });
	if (testInbound.size > MAX_TEST_INBOUND) {
		const oldest = testInbound.keys().next().value;
		if (oldest) {
			testInbound.delete(oldest);
		}
	}

	const response = await fetch(workerUrl, {
		method: "POST",
		headers: {
			"X-Ploy-Email-Trigger": "true",
			"X-Ploy-Email-Id": id,
			"X-Ploy-Email-From": input.from,
			"X-Ploy-Email-To": input.to,
			"Content-Type": "message/rfc822",
		},
		body: buildTestEmail(input, messageId),
	});
	const result: unknown = await response.json().catch(() => null);
	log(
		`Test email to ${input.to} → email() ${response.ok ? "handled" : `failed (${response.status})`}`,
	);
	return { id, status: response.status, result };
}
