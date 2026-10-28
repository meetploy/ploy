import { randomUUID } from "node:crypto";

import { Hono } from "hono";

import { log } from "@/utils/logger.js";

import { parseWorkerEmail, WorkerEmailError } from "@meetploy/shared";

import type { PloyConfig } from "@/config/ploy-config.js";
import type { SqliteDatabase } from "@/utils/sqlite-db.js";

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
		receive: [],
	};

	app.post("/send", async (c) => {
		const body: unknown = await c.req.json().catch(() => null);
		let email;
		try {
			email = parseWorkerEmail(body, policy);
		} catch (error) {
			if (error instanceof WorkerEmailError) {
				return c.json(
					{ code: error.code, message: error.message },
					error.code === "sender_not_allowed" ? 403 : 400,
				);
			}
			throw error;
		}
		const from = email.from.name
			? `${email.from.name} <${email.from.address}>`
			: email.from.address;
		const id = captureEmulatorEmail(db, {
			purpose: "worker",
			from,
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
		return c.json({ id });
	});

	return app;
}
