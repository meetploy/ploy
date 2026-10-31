import { describe, expect, it } from "vitest";

import { AIUsageObserver, normalizeAICost } from "./ai-usage.js";

function observe(
	body: string,
	type = "application/json",
	split = 7,
): AIUsageObserver {
	const observer = new AIUsageObserver(type);
	const bytes = new TextEncoder().encode(body);
	for (let offset = 0; offset < bytes.length; offset += split) {
		observer.push(bytes.subarray(offset, offset + split));
	}
	observer.finish();
	return observer;
}

const sse = (...events: unknown[]): string =>
	events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");

describe("AI usage normalization", () => {
	it.each([0, "0", "0.000001", 0.25, "1e-7", "0e-20000", "5e-324"])(
		"accepts authoritative cost %s",
		(cost) => {
			expect(normalizeAICost(cost)).toBe(String(cost));
		},
	);
	it.each([
		null,
		undefined,
		"",
		" ",
		"NaN",
		NaN,
		Infinity,
		-1,
		"-1",
		"0x10",
		"1e-400",
		"1e-20000",
		{},
		true,
	])("rejects invalid cost %s", (cost) => {
		expect(normalizeAICost(cost)).toBeNull();
	});
	it.each(["application/json", "text/event-stream"])(
		"records underflowing authoritative costs as unknown in %s",
		(type) => {
			const event = {
				usage: { cost_details: { total_cost: "1e-20000" }, cost: 1 },
			};
			const observer = observe(
				type === "application/json" ? JSON.stringify(event) : sse(event),
				type,
			);
			expect(observer.usage).toMatchObject({
				cost: null,
				costStatus: "invalid",
			});
		},
	);
	it("prefers modern total cost and preserves zero", () => {
		const observer = observe(
			JSON.stringify({
				model: "anything",
				usage: {
					cost_details: { total_cost: "0" },
					cost: 1,
					cost_usd_total: 2,
					prompt_tokens: 4,
					completion_tokens: 8,
				},
			}),
		);
		expect(observer.usage).toEqual({
			model: "anything",
			provider: null,
			cost: "0",
			costStatus: "known",
			inputTokens: 4,
			outputTokens: 8,
		});
		expect(observer.finalUsageReceived).toBe(true);
	});
	it("distinguishes missing and invalid costs", () => {
		expect(observe('{"usage":{}}').usage.costStatus).toBe("missing");
		expect(
			observe('{"usage":{"cost":"wrong","cost_usd_total":4}}').usage,
		).toMatchObject({ cost: null, costStatus: "invalid" });
	});
	it.each([
		{ cost_details: { total_cost: "9".repeat(600) }, cost: 1 },
		{ cost: "9".repeat(600), cost_usd_total: 1 },
		{ cost_usd_total: "9".repeat(600) },
	])("does not fall back from an oversized authoritative cost", (usage) => {
		const observer = observe(JSON.stringify({ usage }));
		expect(observer.parserFailed).toBe(false);
		expect(observer.usage).toMatchObject({ cost: null, costStatus: "invalid" });
	});
	it("uses the final cumulative OpenAI event across UTF-8 boundaries", () => {
		const observer = observe(
			sse(
				{ choices: [{ delta: { content: "🔒 private" } }] },
				{ choices: [], usage: { cost: 1, prompt_tokens: 3 } },
				{
					choices: [],
					usage: { cost: 2, prompt_tokens: 3, completion_tokens: 5 },
				},
			) + "data: [DONE]\n\n",
			"text/event-stream",
			1,
		);
		expect(observer.usage).toMatchObject({
			cost: "2",
			inputTokens: 3,
			outputTokens: 5,
		});
		expect(observer.parserFailed).toBe(false);
		expect(JSON.stringify(observer.usage)).not.toContain("private");
	});
	it("merges Anthropic start and delta token counts", () => {
		const observer = observe(
			sse(
				{
					type: "message_start",
					message: { model: "claude", usage: { input_tokens: 10 } },
				},
				{ type: "message_delta", usage: { output_tokens: 9, cost: "0.02" } },
				{ type: "message_stop" },
			),
			"text/event-stream",
		);
		expect(observer.usage).toMatchObject({
			model: "claude",
			inputTokens: 10,
			outputTokens: 9,
			cost: "0.02",
		});
		expect(observer.finalUsageReceived).toBe(true);
	});
	it.each(["text/event-stream", "application/x-ndjson"])(
		"reads AI SDK finish metadata from %s",
		(type) => {
			const event = {
				type: "finish",
				usage: { inputTokens: { total: 9 }, outputTokens: { total: 11 } },
				providerMetadata: { gateway: { cost: "0.004" } },
			};
			const observer = observe(
				type.includes("event") ? sse(event) : `${JSON.stringify(event)}\n`,
				type,
			);
			expect(observer.usage).toMatchObject({
				inputTokens: 9,
				outputTokens: 11,
				cost: "0.004",
			});
			expect(observer.finalUsageReceived).toBe(true);
		},
	);
	it("handles multiline SSE data and comments", () => {
		const observer = observe(
			': ping\ndata: {"choices":[],\ndata: "usage":{"cost":0}}\n\n',
			"text/event-stream",
		);
		expect(observer.usage.cost).toBe("0");
		expect(observer.parserFailed).toBe(false);
	});
	it("marks malformed frames without losing subsequent usage", () => {
		const observer = observe(
			"data: {bad}\n\n" + sse({ choices: [], usage: { cost: 3 } }),
			"text/event-stream",
		);
		expect(observer.parserFailed).toBe(true);
		expect(observer.usage.cost).toBe("3");
	});
	it("bounds buffers and recovers at the next SSE event", () => {
		const observer = observe(
			sse(
				{ content: "x".repeat(1_100_000) },
				{ choices: [], usage: { cost: 3 } },
			),
			"text/event-stream",
			8192,
		);
		expect(observer.parserFailed).toBe(true);
		expect(observer.usage.cost).toBe("3");
	});
	it("reads trailing usage after large image and embedding payloads with bounded memory", () => {
		const observer = observe(
			JSON.stringify({
				data: [
					{
						b64_json: "x".repeat(2_000_000),
						embedding: Array(100_000).fill(0.1),
					},
				],
				usage: { cost: "0.5" },
			}),
			"application/json",
			8192,
		);
		expect(observer.parserFailed).toBe(false);
		expect(observer.usage.cost).toBe("0.5");
	});
	it.each([
		'{"usage":',
		'{"choices":[1,],"usage":{"cost":1}}',
		'{"a":"bad\\x"}',
		'{"a":true} trailing',
	])("marks malformed JSON as a parser failure", (body) => {
		const observer = observe(body);
		expect(observer.parserFailed).toBe(true);
		expect(observer.usage.cost).toBeNull();
	});

	it("records upstream stream errors without storing the error", () => {
		const observer = observe(
			sse({ type: "error", error: { message: "secret" } }),
			"text/event-stream",
		);
		expect(observer.upstreamFailed).toBe(true);
		expect(JSON.stringify(observer.usage)).not.toContain("secret");
	});
	it("captures complete JSON usage before the transport reaches EOF", () => {
		const observer = new AIUsageObserver("application/json");
		observer.push(new TextEncoder().encode('{"usage":{"cost":"0.3"}}'));
		expect(observer.usage.cost).toBe("0.3");
		expect(observer.finalUsageReceived).toBe(true);
	});
	it("ignores nested forged usage and retains only selected metadata", () => {
		const observer = observe(
			JSON.stringify({
				choices: [{ usage: { cost: 900 }, message: { content: "private" } }],
				metadata: { used_provider: "provider", private: "secret" },
				usage: { cost: 0.1 },
			}),
		);
		expect(observer.usage).toMatchObject({ cost: "0.1", provider: "provider" });
		expect(JSON.stringify(observer.usage)).not.toContain("private");
	});
	it("accepts SSE carriage-return delimiters across chunks", () => {
		const observer = observe(
			'data: {"choices":[],"usage":{"cost":1}}\r\r',
			"text/event-stream",
			1,
		);
		expect(observer.usage.cost).toBe("1");
		expect(observer.parserFailed).toBe(false);
	});
	it.each([
		null,
		true,
		false,
		-4,
		1e12,
		{},
		[],
		[1, { a: [false, null] }],
		'escaped " slash \\ line\n🔒',
		"x".repeat(2000),
	])(
		"skips arbitrary JSON content without losing trailing usage",
		(content) => {
			const observer = observe(
				JSON.stringify({ content, usage: { cost: 0 } }),
				"application/json",
				1,
			);
			expect(observer.usage.cost).toBe("0");
			expect(observer.parserFailed).toBe(false);
		},
	);
	it("does not interpret dotted JSON keys as metadata paths", () => {
		const observer = observe('{"usage":{"cost":0.1},"usage.cost":900}');
		expect(observer.usage.cost).toBe("0.1");
	});
	it("honors a duplicate usage key that replaces an earlier object", () => {
		const observer = observe('{"usage":{"cost":1},"usage":null}');
		expect(observer.usage.cost).toBeNull();
	});
	it("honors an oversized duplicate cost without using the earlier value", () => {
		const observer = observe(
			`{"usage":{"cost":1,"cost":"${"9".repeat(600)}","cost_usd_total":2}}`,
		);
		expect(observer.usage).toMatchObject({ cost: null, costStatus: "invalid" });
	});
	it("keeps partial usage priced while flagging missing final usage on disconnect", () => {
		const observer = new AIUsageObserver("text/event-stream");
		observer.push(
			new TextEncoder().encode(
				sse({
					choices: [{ delta: { content: "partial" }, finish_reason: null }],
					usage: { cost: 0.1 },
				}),
			),
		);
		expect(observer.usage.cost).toBe("0.1");
		expect(observer.finalUsageReceived).toBe(false);
		observer.push(
			new TextEncoder().encode(sse({ choices: [], usage: { cost: 0.2 } })),
		);
		expect(observer.usage.cost).toBe("0.2");
		expect(observer.finalUsageReceived).toBe(true);
	});
});

describe("Responses usage normalization", () => {
	it("reads nested completed SSE envelope", () => {
		const observer = observe(
			sse({
				type: "response.completed",
				response: {
					model: "responses-model",
					usage: { input_tokens: 11, output_tokens: 9, cost: "0.2" },
				},
			}),
			"text/event-stream",
		);
		expect(observer.usage).toMatchObject({
			model: "responses-model",
			inputTokens: 11,
			outputTokens: 9,
			cost: "0.2",
		});
		expect(observer.finalUsageReceived).toBe(true);
	});
	it.each(["response.failed", "response.incomplete"])(
		"records %s with usage as an upstream failure",
		(type) => {
			const observer = observe(
				sse({
					type,
					response: {
						status: type.slice("response.".length),
						usage: { input_tokens: 11, output_tokens: 9 },
					},
				}),
				"text/event-stream",
			);
			expect(observer.upstreamFailed).toBe(true);
			expect(observer.finalUsageReceived).toBe(true);
			expect(observer.usage).toMatchObject({
				inputTokens: 11,
				outputTokens: 9,
				cost: null,
			});
		},
	);
	it("does not mistake in-progress usage for final usage", () => {
		const observer = observe(
			sse({
				type: "response.in_progress",
				response: { model: "responses-model", usage: { input_tokens: 11 } },
			}),
			"text/event-stream",
		);
		expect(observer.finalUsageReceived).toBe(false);
	});
	it.each(["failed", "incomplete"])(
		"recognizes JSON status %s without retaining private response output",
		(status) => {
			const observer = observe(
				JSON.stringify({
					object: "response",
					status,
					error: null,
					model: "responses-model",
					output: [{ content: "private" }],
					usage: { input_tokens: 11, output_tokens: 9 },
				}),
			);
			expect(observer.upstreamFailed).toBe(true);
			expect(observer.usage).toMatchObject({
				model: "responses-model",
				inputTokens: 11,
				outputTokens: 9,
			});
		},
	);
});
