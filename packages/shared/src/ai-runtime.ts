import { AI_DELEGATION_RUNTIME_CODE } from "./ai-delegation-client.js";

export const AI_RUNTIME_CODE = `
${AI_DELEGATION_RUNTIME_CODE}
function __ployCreateAiErrorMessage(_status, bodyText, fallback) {
	if (!bodyText) {
		return fallback;
	}

	try {
		const parsed = JSON.parse(bodyText);
		if (typeof parsed?.error === "string") {
			return parsed.error;
		}
		if (typeof parsed?.error?.message === "string") {
			return parsed.error.message;
		}
		if (typeof parsed?.message === "string") {
			return parsed.message;
		}
	} catch {
		// Fall back to the raw text below.
	}

	return bodyText;
}

function __ployParseAiErrorPayload(bodyText) {
	if (!bodyText) {
		return undefined;
	}

	try {
		return JSON.parse(bodyText);
	} catch {
		return undefined;
	}
}

function __ployCreateAiRunError(status, bodyText, fallback) {
	const error = new Error(__ployCreateAiErrorMessage(status, bodyText, fallback));
	error.status = status;
	error.bodyText = bodyText;
	const payload = __ployParseAiErrorPayload(bodyText);
	if (payload !== undefined) {
		error.payload = payload;
	}
	return error;
}

function __ployNormalizeAiRunBody(model, inputs, options) {
	const body = {
		model,
		...inputs,
	};

	if ("prompt" in body) {
		// Ploy's AI proxy rejects a top-level prompt (a stored-prompt
		// reference upstream); messages take precedence when both are given.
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

function __ployGetAiRunUrl(baseUrl) {
	const runBaseUrl = baseUrl.replace(/\\/?v1\\/?$/, "/");
	return new URL(
		"run",
		runBaseUrl.endsWith("/") ? runBaseUrl : runBaseUrl + "/",
	).toString();
}

function __ployGetAiExtraHeaders(options) {
	return Object.fromEntries(
		Object.entries(options?.extraHeaders ?? {}).filter(([key]) => {
			const lowerKey = key.toLowerCase();
			return lowerKey !== "authorization" && lowerKey !== "content-type";
		}),
	);
}

function __ployAssertSupportedAiRunOptions(options) {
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

export function initializeAI(baseUrl, token) {
	return {
		aiGatewayLogId: null,
		...__ployInitializeAiDelegation({ fetch: (url, init) => fetch(url, init) }, baseUrl, token),
		gateway(gatewayId) {
			return {
				async run() {
					throw new Error(
						"env.AI.gateway(" +
							JSON.stringify(gatewayId) +
							").run() is not implemented in Ploy.",
					);
				},
			};
		},
		async run(model, inputs, options) {
			__ployAssertSupportedAiRunOptions(options);
			const response = await fetch(__ployGetAiRunUrl(baseUrl), {
				method: "POST",
				headers: {
					...__ployGetAiExtraHeaders(options),
					"Content-Type": "application/json",
					Authorization: "Bearer " + token,
				},
				body: JSON.stringify(__ployNormalizeAiRunBody(model, inputs, options)),
			});

			if (options?.returnRawResponse || options?.websocket) {
				return response;
			}

			if (inputs?.stream === true) {
				if (!response.ok) {
					const errorText = await response.text();
					throw __ployCreateAiRunError(
						response.status,
						errorText,
						"AI run failed with status " + String(response.status),
					);
				}
				if (!response.body) {
					throw new Error("AI stream response body was empty");
				}
				return response.body;
			}

			const responseText = await response.text();
			if (!response.ok) {
				throw __ployCreateAiRunError(
					response.status,
					responseText,
					"AI run failed with status " + String(response.status),
				);
			}

			return JSON.parse(responseText);
		},
	};
}
`;
