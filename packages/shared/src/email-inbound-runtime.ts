/**
 * The received-email runtime shared by every place an `email()` handler runs:
 * the production handler, the generated worker wrapper, the local emulator and
 * the Next.js dev handler.
 *
 * The runtimes embed createEmailError and createInboundEmailMessage as source
 * text via Function.prototype.toString(), so each must stay self-contained: no
 * imports and no references to module scope, which a bundler may rename. The
 * Next.js package cannot depend on this package at runtime, so its build
 * copies this file to packages/nextjs/src/email-inbound-runtime.ts.
 */

export interface EmailErrorBody {
	code?: string;
	message?: string;
}

/** A refusal from Ploy Email, surfaced to the worker as `EmailError`. */
export function createEmailError(
	status: number,
	data: EmailErrorBody | null,
): Error & { code: string; status: number } {
	const error = new Error(
		data?.message ?? `The email could not be sent (${String(status)})`,
	) as Error & { code: string; status: number };
	error.name = "EmailError";
	error.code = data?.code ?? "send_failed";
	error.status = status;
	return error;
}

/**
 * Posts to the platform's email endpoint for this delivery. `path` is relative
 * to the endpoint (`inbound/<id>/reply`); refusals are thrown as `EmailError`.
 */
export type InboundEmailCall = (
	path: string,
	init: {
		method: "POST";
		headers: Record<string, string>;
		body: string | Uint8Array<ArrayBuffer>;
	},
) => Promise<unknown>;

export interface InboundEmailMessage {
	readonly from: string;
	readonly to: string;
	readonly headers: Headers;
	readonly raw: ReadableStream<Uint8Array>;
	readonly rawSize: number;
	setReject: (reason: string) => void;
	forward: (
		rcptTo: string,
		headers?: Headers | Record<string, string>,
		options?: { relayReplies?: boolean; subjectTag?: boolean },
	) => Promise<void>;
	reply: (options?: unknown) => Promise<{ id: string; messageId: string }>;
}

export interface InboundEmail {
	message: InboundEmailMessage;
	/** The response body the platform expects for the delivery. */
	result: () => { success: true; rejected?: string };
	/**
	 * The Ploy Email error code behind a failed delivery: the `code` of an
	 * `EmailError` the handler threw, else of the last refused reply/forward.
	 */
	errorCode: (error: unknown) => string | undefined;
}

/**
 * Turns a delivery request (raw MIME body plus `X-Ploy-Email-*` headers) into
 * the message passed to the worker's `email()` handler.
 */
export async function createInboundEmailMessage(
	request: Request,
	call: InboundEmailCall,
	emailError: (status: number, data: EmailErrorBody | null) => Error,
): Promise<InboundEmail> {
	const maxForwardBytes = 10 * 1024 * 1024;
	const maxHeaderBytes = 256 * 1024;
	const id = request.headers.get("X-Ploy-Email-Id") ?? "";
	const raw = new Uint8Array(await request.arrayBuffer());
	const base = `inbound/${encodeURIComponent(id)}/`;
	let refusedCode: string | undefined;
	const platform: InboundEmailCall = async (path, init) => {
		try {
			return await call(path, init);
		} catch (error) {
			const code = (error as { code?: unknown } | null)?.code;
			if (typeof code === "string") {
				refusedCode = code;
			}
			throw error;
		}
	};

	const head = new TextDecoder().decode(
		raw.subarray(0, Math.min(raw.byteLength, maxHeaderBytes)),
	);
	const end = head.search(/\r?\n\r?\n/);
	const block = (end === -1 ? head : head.slice(0, end)).replace(
		/\r?\n[ \t]+/g,
		" ",
	);
	const headers = new Headers();
	for (const line of block.split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) {
			continue;
		}
		try {
			headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
		} catch {
			// Skip header names or values the Headers class refuses.
		}
	}

	let rejectReason: string | null = null;
	const message: InboundEmailMessage = {
		from: request.headers.get("X-Ploy-Email-From") ?? "",
		to: request.headers.get("X-Ploy-Email-To") ?? "",
		headers,
		rawSize: raw.byteLength,
		get raw() {
			return new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(raw.slice());
					controller.close();
				},
			});
		},
		setReject(reason) {
			rejectReason = String(reason || "Rejected by the worker").slice(0, 1000);
		},
		async forward(rcptTo, extraHeaders, options) {
			if (raw.byteLength > maxForwardBytes) {
				throw emailError(400, {
					code: "invalid_request",
					message: "Messages larger than 10 MB cannot be forwarded.",
				});
			}
			const requestHeaders: Record<string, string> = {
				"Content-Type": "message/rfc822",
			};
			if (extraHeaders) {
				requestHeaders["X-Email-Headers"] = JSON.stringify(
					extraHeaders instanceof Headers
						? Object.fromEntries(extraHeaders.entries())
						: extraHeaders,
				);
			}
			const query = new URLSearchParams({ to: String(rcptTo) });
			if (options?.relayReplies) {
				query.set("relay", "1");
			}
			if (options?.subjectTag) {
				query.set("tag", "1");
			}
			await platform(`${base}forward?${query.toString()}`, {
				method: "POST",
				headers: requestHeaders,
				body: raw,
			});
		},
		async reply(options) {
			const data = (await platform(`${base}reply`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(options ?? {}),
			})) as { id: string; messageId: string };
			return { id: data.id, messageId: data.messageId };
		},
	};

	return {
		message,
		result() {
			return rejectReason
				? { success: true, rejected: rejectReason }
				: { success: true };
		},
		errorCode(error) {
			const thrown = error as { name?: unknown; code?: unknown } | null;
			if (thrown?.name === "EmailError" && typeof thrown.code === "string") {
				return thrown.code;
			}
			return refusedCode;
		},
	};
}
