import { EmailError } from "@/errors.js";
import { sendEmail } from "@/send.js";

import { EmailPurpose } from "@meetploy/db";
import { parseWorkerEmail, WorkerEmailError } from "@meetploy/shared";

import type { Mailbox, WorkerEmailSenderPolicy } from "@meetploy/shared";

/** Back to the `Name <address>` form {@link sendEmail} parses. */
function mailboxString(mailbox: Mailbox): string {
	return mailbox.name
		? `${mailbox.name} <${mailbox.address}>`
		: mailbox.address;
}

export interface WorkerSendInput {
	organizationId: string;
	projectId: string;
	policy: WorkerEmailSenderPolicy;
	/** The message as worker code passed it to `env.EMAIL.send()`. */
	message: unknown;
}

export interface WorkerSendResult {
	/** Ploy message ID of the first recipient. */
	id: string;
	/** The Message-ID header, which replies quote in In-Reply-To. */
	messageId: string;
}

/**
 * Sends an email from worker code: validated against the project's sender
 * policy, then sent once to all of its recipients through {@link sendEmail},
 * which checks approval, sender domain, suppression and quotas for every
 * recipient before anything goes out.
 */
export async function sendWorkerEmail(
	input: WorkerSendInput,
): Promise<WorkerSendResult> {
	let email;
	try {
		email = parseWorkerEmail(input.message, input.policy);
	} catch (error) {
		if (error instanceof WorkerEmailError) {
			throw new EmailError(error.code, error.message);
		}
		throw error;
	}

	const sent = await sendEmail({
		organizationId: input.organizationId,
		projectId: input.projectId,
		purpose: EmailPurpose.WORKER,
		from: mailboxString(email.from),
		to: email.to,
		cc: email.cc,
		bcc: email.bcc,
		replyTo: email.replyTo ? mailboxString(email.replyTo) : undefined,
		subject: email.subject,
		html: email.html,
		text: email.text,
		headers: email.headers,
	});
	return { id: sent.id, messageId: sent.messageId };
}
