import { createAIDelegationClient } from "@meetploy/shared";

import type { Ai, AiGateway, AiRunOptions } from "@meetploy/types";

interface AiRunError extends Error {
	status: number;
	bodyText: string;
	payload?: unknown;
}

function createErrorMessage(
	_status: number,
	bodyText: string,
	fallback: string,
): string {
	if (!bodyText) {
		return fallback;
	}

	try {
		const parsed = JSON.parse(bodyText) as {
			error?: { message?: string } | string;
			message?: string;
		};
		if (typeof parsed.error === "string") {
			return parsed.error;
		}
		if (parsed.error && typeof parsed.error.message === "string") {
			return parsed.error.message;
		}
		if (typeof parsed.message === "string") {
			return parsed.message;
		}
	} catch {
		// Fall back to the raw response text below.
	}

	return bodyText;
}

function parseErrorPayload(bodyText: string): unknown {
	if (!bodyText) {
		return undefined;
	}

	try {
		return JSON.parse(bodyText);
	} catch {
		return undefined;
	}
}

function createAiRunError(
	status: number,
	bodyText: string,
	fallback: string,
): AiRunError {
	const error = new Error(
		createErrorMessage(status, bodyText, fallback),
	) as AiRunError;
	error.status = status;
	error.bodyText = bodyText;
	const payload = parseErrorPayload(bodyText);
	if (payload !== undefined) {
		error.payload = payload;
	}
	return error;
}

function normalizeRunBody(
	model: string,
	inputs: Record<string, unknown>,
	options?: AiRunOptions,
): Record<string, unknown> {
	const body: Record<string, unknown> = {
		model,
		...inputs,
	};

	// Cloudflare's examples commonly pass `prompt`; translate that into the
	// OpenAI-compatible payload shape expected by Ploy's upstream gateway.
	// Ploy's AI proxy rejects a top-level prompt (a stored-prompt reference
	// upstream), so messages take precedence when both are given.
	if ("prompt" in body) {
		if (!("messages" in body)) {
			body.messages = [{ role: "user", content: body.prompt }];
		}
		delete body.prompt;
	}

	if (options?.prefix !== undefined) {
		body.prefix = options.prefix;
	}

	return body;
}

function getRunUrl(baseUrl: string): string {
	const runBaseUrl = baseUrl.replace(/\/?v1\/?$/, "/");
	return new URL(
		"run",
		runBaseUrl.endsWith("/") ? runBaseUrl : `${runBaseUrl}/`,
	).toString();
}

function getExtraHeaders(options?: AiRunOptions): Record<string, string> {
	return Object.fromEntries(
		Object.entries(options?.extraHeaders ?? {}).filter(([key]) => {
			const lowerKey = key.toLowerCase();
			return lowerKey !== "authorization" && lowerKey !== "content-type";
		}),
	);
}

function assertSupportedOptions(options?: AiRunOptions): void {
	if (options?.queueRequest === true) {
		throw new Error("env.AI.run() does not support queueRequest in Ploy.");
	}

	if (options?.gateway !== undefined) {
		throw new Error(
			"env.AI.run() does not support gateway overrides in Ploy. Use env.AI.gateway() when available.",
		);
	}

	if ((options?.tags?.length ?? 0) > 0) {
		throw new Error("env.AI.run() does not support tags in Ploy.");
	}
}

export function createAiBinding(baseUrl: string, token: string): Ai {
	function runAi(
		model: string,
		inputs: Record<string, unknown> & { stream: true },
		options?: AiRunOptions,
	): Promise<ReadableStream>;
	function runAi(
		model: string,
		inputs: Record<string, unknown>,
		options: AiRunOptions & ({ returnRawResponse: true } | { websocket: true }),
	): Promise<Response>;
	function runAi<T = unknown>(
		model: string,
		inputs: Record<string, unknown>,
		options?: AiRunOptions,
	): Promise<T>;
	async function runAi<T = unknown>(
		model: string,
		inputs: Record<string, unknown>,
		options?: AiRunOptions,
	): Promise<T | Response | ReadableStream> {
		assertSupportedOptions(options);
		const url = getRunUrl(baseUrl);
		const extraHeaders = getExtraHeaders(options);
		const response = await fetch(url, {
			method: "POST",
			headers: {
				...extraHeaders,
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(normalizeRunBody(model, inputs, options)),
		});

		if (options?.returnRawResponse || options?.websocket) {
			return response;
		}

		if (inputs.stream === true) {
			if (!response.ok) {
				const errorText = await response.text();
				throw createAiRunError(
					response.status,
					errorText,
					`AI run failed with status ${String(response.status)}`,
				);
			}
			if (!response.body) {
				throw new Error("AI stream response body was empty");
			}
			return response.body;
		}

		const responseText = await response.text();
		if (!response.ok) {
			throw createAiRunError(
				response.status,
				responseText,
				`AI run failed with status ${String(response.status)}`,
			);
		}

		return JSON.parse(responseText) as T;
	}

	return {
		aiGatewayLogId: null,
		...createAIDelegationClient(
			{ fetch: (url, init) => fetch(url, init) },
			baseUrl,
			token,
		),
		gateway(gatewayId: string): AiGateway {
			return {
				async run(_request: unknown | unknown[]): Promise<Response> {
					throw new Error(
						`env.AI.gateway(${JSON.stringify(gatewayId)}).run() is not implemented in Ploy.`,
					);
				},
			};
		},
		run: runAi,
	};
}
