import { AIUsageJSON } from "./ai-usage-json.js";

export interface AIUsage {
	model: string | null;
	provider: string | null;
	inputTokens: number | null;
	outputTokens: number | null;
	cost: string | null;
	costStatus: "known" | "missing" | "invalid";
}

export interface AIUsageEvent extends AIUsage {
	id: string;
	createdAt: string;
	organizationId: string;
	projectId: string;
	deploymentId?: string;
	tenantId?: string;
	taskId?: string;
	grantId?: string;
	route: string;
	method: string;
	/** Must tell neither the caller nor when it was, except for the full hour. */
	anonymous?: boolean;
	/** Validated app attribution from `x-llmgateway-*` request headers. */
	attribution?: Record<string, string>;
	/** Attribution headers dropped as invalid or over a limit. */
	attributionDropped?: number;
	status: number;
	durationMs: number;
	outcome: "completed" | "cancelled" | "upstream_error";
	meteringOutcome: "priced" | "unknown_cost" | "parser_error";
	finalUsageMissing: boolean;
}

function object(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function normalizeAICost(value: unknown): string | null {
	if (typeof value !== "number" && typeof value !== "string") {
		return null;
	}
	if (
		typeof value === "string" &&
		(value.length > 128 || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))
	) {
		return null;
	}
	const number = Number(value);
	if (
		typeof value === "string" &&
		number === 0 &&
		/[1-9]/.test(value.split(/e/i)[0])
	) {
		return null;
	}
	return Number.isFinite(number) && number >= 0 ? String(value) : null;
}

function tokenCount(value: unknown): number | null {
	const count = typeof value === "object" ? object(value).total : value;
	return typeof count === "number" &&
		Number.isInteger(count) &&
		count >= 0 &&
		count <= 2_147_483_647
		? count
		: null;
}

function identifier(value: unknown): string | null {
	return typeof value === "string" && value.length <= 256 ? value : null;
}

// Buffers are bounded independently of completion length. Oversized or malformed
// frames are parser failures, never a reason to interrupt the response.
const MAX_BUFFER_CHARS = 1_048_576;

export class AIUsageObserver {
	public readonly usage: AIUsage = {
		model: null,
		provider: null,
		inputTokens: null,
		outputTokens: null,
		cost: null,
		costStatus: "missing",
	};
	public parserFailed = false;
	public upstreamFailed = false;
	public finalUsageReceived = false;
	private readonly decoder = new TextDecoder("utf-8", { fatal: true });
	private buffer = "";
	private readonly json = new AIUsageJSON();
	private jsonObserved = false;
	private eventData = "";
	private droppingLine = false;
	private previousCR = false;
	private droppingEvent = false;
	private readonly streaming: boolean;
	private readonly sse: boolean;
	private readonly supported: boolean;

	public constructor(contentType: string) {
		this.sse = contentType.includes("text/event-stream");
		this.streaming =
			this.sse ||
			contentType.includes("ndjson") ||
			contentType.includes("jsonl");
		this.supported = this.streaming || contentType.includes("application/json");
	}

	public push(chunk: Uint8Array): void {
		if (!this.supported) {
			return;
		}
		try {
			// Limit transient decoded allocations even if the transport gives us a
			// single very large chunk (for example, a base64 image response).
			for (let offset = 0; offset < chunk.length; offset += 8192) {
				this.append(
					this.decoder.decode(chunk.subarray(offset, offset + 8192), {
						stream: true,
					}),
				);
			}
		} catch {
			this.parserFailed = true;
		}
	}

	public finish(): void {
		if (!this.supported) {
			this.parserFailed = true;
			return;
		}
		try {
			this.append(this.decoder.decode());
		} catch {
			this.parserFailed = true;
		}
		if (this.streaming) {
			if (this.buffer) {
				this.line(this.buffer.replace(/\r$/, ""));
			}
			if (this.sse) {
				this.event();
			}
		} else if (!this.parserFailed) {
			try {
				this.observe(this.json.finish(), true);
			} catch {
				this.parserFailed = true;
			}
		}
		this.buffer = "";
		this.eventData = "";
	}

	private append(text: string): void {
		if (!this.streaming) {
			if (!this.parserFailed) {
				this.json.push(text);
				if (!this.jsonObserved && this.json.value) {
					this.observe(this.json.value, true);
					this.jsonObserved = true;
				}
			}
			return;
		}
		for (const part of text.split(/(?<=[\r\n])/)) {
			if (this.previousCR && part === "\n") {
				this.previousCR = false;
				continue;
			}
			this.previousCR = part.endsWith("\r");
			const ended = /[\r\n]$/.test(part);
			if (
				!this.droppingLine &&
				this.buffer.length + part.length > MAX_BUFFER_CHARS
			) {
				this.buffer = "";
				this.droppingLine = true;
				this.droppingEvent = true;
				this.parserFailed = true;
			}
			if (!this.droppingLine) {
				this.buffer += part;
			}
			if (ended) {
				if (!this.droppingLine) {
					this.line(this.buffer.replace(/[\r\n]$/, ""));
				}
				this.buffer = "";
				this.droppingLine = false;
			}
		}
	}

	private line(line: string): void {
		if (!this.sse) {
			if (line.trim()) {
				this.parse(line);
			}
			return;
		}
		if (line === "") {
			this.event();
			return;
		}
		if (!line.startsWith("data:") || this.droppingEvent) {
			return;
		}
		const data = line.slice(5).replace(/^ /, "");
		if (this.eventData.length + data.length > MAX_BUFFER_CHARS) {
			this.eventData = "";
			this.droppingEvent = true;
			this.parserFailed = true;
		} else {
			this.eventData += `${data}\n`;
		}
	}

	private event(): void {
		if (!this.droppingEvent && this.eventData.trim()) {
			this.parse(this.eventData.trim());
		}
		this.eventData = "";
		this.droppingEvent = false;
	}

	private parse(text: string, complete = false): void {
		if (text === "[DONE]") {
			return;
		}
		try {
			this.observe(JSON.parse(text) as unknown, complete);
		} catch {
			this.parserFailed = true;
		}
	}

	private observe(value: unknown, complete: boolean): void {
		const root = object(value);
		const responseEvent =
			typeof root.type === "string" && root.type.startsWith("response.");
		const response = responseEvent ? object(root.response) : root;
		if (
			root.type === "error" ||
			root.error ||
			root.type === "response.failed" ||
			root.type === "response.incomplete" ||
			response.status === "failed" ||
			response.status === "incomplete" ||
			response.error
		) {
			this.upstreamFailed = true;
		}
		const envelope =
			root.type === "message_start" ? object(root.message) : response;
		const usage = object(envelope.usage);
		const providerMetadata = object(envelope.providerMetadata);
		const gateway = object(providerMetadata.gateway);
		const llm = object(providerMetadata.llmgateway);
		const llmUsage = object(llm.usage);
		const metadata = object(envelope.metadata);
		this.usage.model =
			identifier(llm.usedModel) ??
			identifier(metadata.used_model) ??
			identifier(envelope.model) ??
			identifier(envelope.modelId) ??
			this.usage.model;
		this.usage.provider =
			identifier(llm.usedProvider) ??
			identifier(metadata.used_provider) ??
			identifier(envelope.provider) ??
			identifier(llm.provider) ??
			this.usage.provider;
		this.usage.inputTokens =
			tokenCount(
				usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens,
			) ?? this.usage.inputTokens;
		this.usage.outputTokens =
			tokenCount(
				usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens,
			) ?? this.usage.outputTokens;
		const costSources = [usage, llmUsage, llm, gateway];
		let hasCost = false;
		for (const source of costSources) {
			const details = object(source.cost_details);
			const rawCost =
				details.total_cost !== undefined
					? details.total_cost
					: source.cost !== undefined
						? source.cost
						: source.cost_usd_total;
			if (rawCost === undefined) {
				continue;
			}
			hasCost = true;
			this.usage.cost = normalizeAICost(rawCost);
			this.usage.costStatus = this.usage.cost === null ? "invalid" : "known";
			break;
		}
		const hasUsage = Object.keys(usage).length > 0 || hasCost;
		if (hasUsage && root.type !== "message_start") {
			this.finalUsageReceived =
				complete ||
				root.type === "finish" ||
				root.type === "message_delta" ||
				root.type === "response.completed" ||
				root.type === "response.failed" ||
				root.type === "response.incomplete" ||
				(Array.isArray(root.choices) &&
					(root.choices.length === 0 ||
						root.choices.every(
							(choice: unknown) =>
								typeof object(choice).finish_reason === "string",
						)));
			if (!hasCost) {
				this.usage.cost = null;
				this.usage.costStatus = "missing";
			}
		}
	}
}
