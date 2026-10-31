const usageFields = [
	"prompt_tokens",
	"completion_tokens",
	"input_tokens",
	"output_tokens",
	"inputTokens",
	"outputTokens",
	"inputTokens.total",
	"outputTokens.total",
	"cost",
	"cost_usd_total",
	"cost_details.total_cost",
];
const fields = new Set([
	"model",
	"modelId",
	"provider",
	"type",
	"status",
	"message.model",
	"metadata.used_model",
	"metadata.used_provider",
	"providerMetadata.llmgateway.usedModel",
	"providerMetadata.llmgateway.usedProvider",
	"providerMetadata.llmgateway.provider",
	...usageFields.flatMap((field) =>
		[
			"usage",
			"message.usage",
			"providerMetadata.llmgateway.usage",
			"providerMetadata.llmgateway",
			"providerMetadata.gateway",
		].map((prefix) => `${prefix}.${field}`),
	),
]);
const prefixes = new Set(
	[...fields].flatMap((field) => {
		const parts = field.split(".");
		return parts.map((_, index) => parts.slice(0, index + 1).join("."));
	}),
);
prefixes.add("choices");
prefixes.add("error");

type State =
	| "keyOrEnd"
	| "key"
	| "colon"
	| "value"
	| "valueOrEnd"
	| "commaOrEnd";
interface Frame {
	kind: "object" | "array";
	state: State;
	path: string | undefined;
	key?: string;
}

// Validate JSON incrementally, retaining only whitelisted metering scalars.
// Completion text, embedding vectors and base64 images never accumulate here.
export class AIUsageJSON {
	private readonly result: Record<string, unknown> = {};
	private readonly stack: Frame[] = [];
	private started = false;
	private done = false;
	private token: "string" | "literal" | undefined;
	private tokenValue = "";
	private truncated = false;
	private escaped = false;
	private unicodeRemaining = 0;

	public get value(): Record<string, unknown> | undefined {
		return this.done ? this.result : undefined;
	}

	public push(text: string): void {
		for (const char of text) {
			if (this.token === "string") {
				this.keep(char);
				if (this.unicodeRemaining) {
					if (!/[\da-f]/i.test(char)) {
						this.invalid();
					}
					this.unicodeRemaining--;
				} else if (this.escaped) {
					if (char === "u") {
						this.unicodeRemaining = 4;
					} else if (!'"\\/bfnrt'.includes(char)) {
						this.invalid();
					}
					this.escaped = false;
				} else if (char === "\\") {
					this.escaped = true;
				} else if (char === '"') {
					this.endToken();
				} else if (char.charCodeAt(0) < 32) {
					this.invalid();
				}
				continue;
			}
			if (this.token === "literal") {
				if (!/[\s,\]}]/.test(char)) {
					this.keep(char);
					continue;
				}
				this.endToken();
			}
			if (/\s/.test(char)) {
				if (!/[ \r\n\t]/.test(char)) {
					this.invalid();
				}
				continue;
			}
			if (this.done) {
				this.invalid();
			}
			const frame = this.stack.at(-1);
			if (char === '"') {
				this.token = "string";
				this.tokenValue = char;
				this.truncated = false;
			} else if (char === "{" || char === "[") {
				const path = this.beginValue();
				this.set(path, char === "{" ? {} : []);
				if (this.stack.length >= 64) {
					this.invalid();
				}
				this.stack.push({
					kind: char === "{" ? "object" : "array",
					state: char === "{" ? "keyOrEnd" : "valueOrEnd",
					path,
				});
			} else if (char === "}" || char === "]") {
				if (
					!frame ||
					frame.kind !== (char === "}" ? "object" : "array") ||
					!["keyOrEnd", "valueOrEnd", "commaOrEnd"].includes(frame.state)
				) {
					this.invalid();
				}
				this.stack.pop();
				if (!this.stack.length) {
					this.done = true;
				}
			} else if (char === ":") {
				if (!frame || frame.state !== "colon") {
					this.invalid();
				}
				frame.state = "value";
			} else if (char === ",") {
				if (!frame || frame.state !== "commaOrEnd") {
					this.invalid();
				}
				frame.state = frame.kind === "object" ? "key" : "value";
			} else {
				this.token = "literal";
				this.tokenValue = char;
				this.truncated = false;
			}
		}
	}

	public finish(): Record<string, unknown> {
		if (this.token === "literal") {
			this.endToken();
		}
		if (this.token || !this.done || this.stack.length) {
			this.invalid();
		}
		return this.result;
	}

	private keep(char: string): void {
		if (this.tokenValue.length + char.length <= 512) {
			this.tokenValue += char;
		} else {
			this.truncated = true;
		}
	}

	private endToken(): void {
		const kind = this.token;
		const frame = this.stack.at(-1);
		// Preserve an invalid value's presence so cost precedence cannot fall back.
		const value: unknown =
			this.truncated && kind === "string" ? null : JSON.parse(this.tokenValue);
		if (this.truncated && kind !== "string") {
			this.invalid();
		}
		this.token = undefined;
		this.tokenValue = "";
		if (frame && (frame.state === "keyOrEnd" || frame.state === "key")) {
			if (kind !== "string") {
				this.invalid();
			}
			frame.key = typeof value === "string" ? value : undefined;
			frame.state = "colon";
		} else {
			const path = this.beginValue();
			if (path === "error") {
				this.set(path, Boolean(value));
			} else if (path) {
				this.set(path, fields.has(path) ? value : undefined);
			}
			if (!this.stack.length) {
				this.done = true;
			}
		}
	}

	private beginValue(): string | undefined {
		const frame = this.stack.at(-1);
		if (!frame) {
			if (this.started) {
				this.invalid();
			}
			this.started = true;
			return "";
		}
		if (frame.state !== "value" && frame.state !== "valueOrEnd") {
			this.invalid();
		}
		frame.state = "commaOrEnd";
		if (
			frame.kind !== "object" ||
			frame.path === undefined ||
			frame.key === undefined ||
			frame.key.includes(".")
		) {
			return undefined;
		}
		const path = frame.path ? `${frame.path}.${frame.key}` : frame.key;
		return prefixes.has(path) ? path : undefined;
	}

	private set(path: string | undefined, value: unknown): void {
		if (!path) {
			return;
		}
		const parts = path.split(".");
		const key = parts.pop()!;
		let target = this.result;
		for (const part of parts) {
			const child = target[part];
			if (!child || typeof child !== "object" || Array.isArray(child)) {
				return;
			}
			target = child as Record<string, unknown>;
		}
		target[key] = value;
	}

	private invalid(): never {
		throw new Error("Invalid AI usage JSON");
	}
}
