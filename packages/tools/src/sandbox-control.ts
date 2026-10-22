export class SandboxControlError extends Error {
	constructor(
		readonly status: number,
		readonly code: string | undefined,
		message: string,
	) {
		super(message);
	}
}

export async function requestSandbox(
	externalId: string,
	action: string,
	body: Record<string, unknown>,
	options: {
		token?: string;
		signal?: AbortSignal;
		timeoutMs?: number;
		throwOnError?: boolean;
		transport?: (
			url: string,
			options: {
				method: string;
				signal: AbortSignal;
				headers: Record<string, string>;
				body: string;
			},
		) => Promise<Response>;
	} = {},
): Promise<Response> {
	const base = getSandboxServiceBaseUrl();
	const token = options.token ?? process.env.SANDBOX_AUTH_TOKEN;
	const deadline = AbortSignal.timeout(options.timeoutMs ?? 30_000);
	const signal = options.signal
		? AbortSignal.any([options.signal, deadline])
		: deadline;
	const response = await (options.transport ?? fetch)(
		`${base}/v1/sandboxes/${encodeURIComponent(externalId)}/${action}`,
		{
			method: "POST",
			signal,
			headers: {
				"Content-Type": "application/json",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify(body),
		},
	);
	if (!response.ok && options.throwOnError !== false) {
		const error = (await response.json().catch(() => ({}))) as {
			error?: string;
			code?: string;
			requestId?: string;
		};
		const message =
			error.error ?? `Sandbox ${action} failed (${String(response.status)})`;
		// Production redacts the cause to a request id; keep it so the failure
		// can be matched to the sandbox service's log entry.
		throw new SandboxControlError(
			response.status,
			error.code,
			typeof error.requestId === "string" &&
			/^[\w-]{1,64}$/.test(error.requestId)
				? `${message} (request ${error.requestId})`
				: message,
		);
	}
	return response;
}

export function getSandboxServiceBaseUrl(
	configured = process.env.SANDBOX_URL,
): string {
	return (configured?.trim() || "http://localhost:4006").replace(/\/$/, "");
}
