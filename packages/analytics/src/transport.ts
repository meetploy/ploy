import {
	batchBody,
	byteLength,
	MAX_BATCH_BYTES,
	MAX_BATCH_EVENTS,
	validateProperties,
	validateRevenue,
	normalizeCampaignValue,
	PURCHASE_EVENT,
	REFUND_EVENT,
	normalizeAnalyticsIdentity,
} from "./wire.js";

import type {
	AnalyticsEvent,
	AnalyticsRevenue,
	EventContext,
	Properties,
	AnalyticsIdentity,
} from "./wire.js";

export interface TransportOptions {
	endpoint: string;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	uuid?: () => string;
	maxQueueSize?: number;
	batchSize?: number;
	maxAttempts?: number;
	timeoutMs?: number;
	flushIntervalMs?: number;
	retryDelayMs?: number;
	flushTimeoutMs?: number;
}
export interface FlushResult {
	sent: number;
	dropped: number;
	pending: number;
}
function bounded(
	value: number | undefined,
	fallback: number,
	max: number,
): number {
	const n = value ?? fallback;
	if (!Number.isInteger(n) || n < 1 || n > max) {
		throw new Error(`Expected integer between 1 and ${max}`);
	}
	return n;
}
export class AnalyticsTransport {
	private readonly queue: AnalyticsEvent[] = [];
	private readonly sendFetch: typeof globalThis.fetch;
	private readonly limit: number;
	private readonly batchSize: number;
	private readonly attempts: number;
	private readonly timeout: number;
	private readonly interval: number;
	private readonly retryDelay: number;
	private timer?: ReturnType<typeof setInterval>;
	private active?: Promise<FlushResult>;
	private controller?: AbortController;
	private generation = 0;
	private inFlight = 0;
	private enabled = false;
	private destroyed = false;
	public readonly now: () => number;
	public readonly uuid: () => string;
	public constructor(
		private readonly key: string,
		options: TransportOptions,
	) {
		const url = new URL(options.endpoint);
		if (
			url.protocol !== "https:" &&
			!(
				url.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
			)
		) {
			throw new Error("Analytics endpoint must use HTTPS");
		}
		if (url.username || url.password || url.search || url.hash) {
			throw new Error(
				"Analytics endpoint must not contain credentials, query or fragment",
			);
		}
		this.sendFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
		this.now = options.now ?? Date.now;
		this.uuid = options.uuid ?? (() => globalThis.crypto.randomUUID());
		this.limit = bounded(options.maxQueueSize, 1000, 5000);
		this.batchSize = bounded(
			options.batchSize,
			MAX_BATCH_EVENTS,
			MAX_BATCH_EVENTS,
		);
		this.attempts = bounded(options.maxAttempts, 3, 10);
		this.timeout = bounded(options.timeoutMs, 5000, 30000);
		this.interval = bounded(options.flushIntervalMs, 10000, 3600000);
		this.retryDelay = bounded(options.retryDelayMs, 250, 10000);
		this.flushTimeout = bounded(options.flushTimeoutMs, 15000, 120000);
		this.endpoint = url.href;
	}
	public get consent(): boolean {
		return this.enabled && !this.destroyed;
	}
	public setConsent(granted: boolean): void {
		if (this.destroyed) {
			return;
		}
		this.clear();
		this.enabled = granted;
		if (granted) {
			this.timer = setInterval(() => {
				void this.flush();
			}, this.interval);
			if (typeof this.timer === "object" && "unref" in this.timer) {
				this.timer.unref();
			}
		}
	}
	private clear(): void {
		this.generation++;
		this.controller?.abort();
		this.queue.length = 0;
		if (this.timer) {
			clearInterval(this.timer);
		}
		this.timer = undefined;
		this.inFlight = 0;
	}
	public track(
		name: string,
		anonymousId: string,
		properties?: Properties,
		context?: EventContext,
		version = 1,
		identity?: AnalyticsIdentity,
		revenue?: AnalyticsRevenue,
	): boolean {
		if (!this.consent) {
			return false;
		}
		if (
			!["$identify", PURCHASE_EVENT, REFUND_EVENT].includes(name) &&
			!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(name)
		) {
			throw new Error("Invalid event name");
		}
		if (revenue) {
			validateRevenue(name, revenue);
		} else if (name === PURCHASE_EVENT || name === REFUND_EVENT) {
			throw new Error(`${name} requires revenue`);
		}
		if (
			typeof anonymousId !== "string" ||
			!anonymousId ||
			anonymousId.length > 128
		) {
			throw new Error("Invalid anonymous ID");
		}
		if (!Number.isSafeInteger(version) || version < 1 || version > 1000) {
			throw new Error("Invalid event version");
		}
		if (name === "$identify" && !identity) {
			throw new Error("Identify requires explicit identity traits");
		}
		if (properties) {
			validateProperties(properties);
		}
		const id = this.uuid();
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
				id,
			)
		) {
			throw new Error("Event ID factory must return UUIDs");
		}
		const event: AnalyticsEvent = {
			id,
			name,
			version,
			timestamp: new Date(this.now()).toISOString(),
			anonymousId,
			...(identity ? { identity: normalizeAnalyticsIdentity(identity) } : {}),
			...(properties ? { properties: { ...properties } } : {}),
			...(revenue ? { revenue: { ...revenue } } : {}),
			...(context ? { context: sanitizeContext(context) } : {}),
		};
		if (byteLength(batchBody([event])) > MAX_BATCH_BYTES) {
			throw new Error("Event exceeds batch byte limit");
		}
		if (this.queue.length + this.inFlight >= this.limit) {
			return false;
		}
		this.queue.push(event);
		return true;
	}
	public flush(): Promise<FlushResult> {
		if (this.active) {
			return this.active;
		}
		if (!this.consent) {
			return Promise.resolve({ sent: 0, dropped: 0, pending: 0 });
		}
		const work = this.drain();
		this.active = work;
		void work.finally(() => {
			if (this.active === work) {
				this.active = undefined;
			}
		});
		return work;
	}
	private async drain(): Promise<FlushResult> {
		const generation = this.generation;
		let remaining = this.queue.length;
		let sent = 0;
		let dropped = 0;
		let expired = false;
		const deadline = setTimeout(() => {
			expired = true;
			this.controller?.abort();
		}, this.flushTimeout);
		try {
			while (
				remaining > 0 &&
				generation === this.generation &&
				this.consent &&
				!expired
			) {
				const batch: AnalyticsEvent[] = [];
				while (
					batch.length < this.batchSize &&
					batch.length < remaining &&
					this.queue[batch.length]
				) {
					const candidate = this.queue[batch.length];
					if (byteLength(batchBody([...batch, candidate])) > MAX_BATCH_BYTES) {
						break;
					}
					batch.push(candidate);
				}
				this.queue.splice(0, batch.length);
				this.inFlight = batch.length;
				remaining -= batch.length;
				const body = batchBody(batch);
				let delivered = false;
				for (
					let attempt = 0;
					attempt < this.attempts &&
					generation === this.generation &&
					this.consent &&
					!expired;
					attempt++
				) {
					const status = await this.request(body);
					if (status >= 200 && status < 300) {
						delivered = true;
						break;
					}
					if (status > 0 && status !== 429 && status < 500) {
						break;
					}
					if (
						attempt + 1 < this.attempts &&
						generation === this.generation &&
						!expired
					) {
						await this.delay(Math.min(this.retryDelay * 2 ** attempt, 10000));
					}
				}
				if (delivered) {
					sent += batch.length;
				} else {
					dropped += batch.length;
				}
				this.inFlight = 0;
			}
			return { sent, dropped, pending: this.queue.length };
		} finally {
			clearTimeout(deadline);
			this.inFlight = 0;
		}
	}
	private async request(body: string): Promise<number> {
		const controller = new AbortController();
		this.controller = controller;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cancelled = new Promise<number>((resolve) => {
			controller.signal.addEventListener(
				"abort",
				() => {
					resolve(0);
				},
				{ once: true },
			);
			timer = setTimeout(() => {
				controller.abort();
			}, this.timeout);
		});
		try {
			return await Promise.race([
				Promise.resolve()
					.then(() => {
						if (controller.signal.aborted) {
							throw new Error("Analytics delivery cancelled");
						}
						return this.sendFetch(this.endpoint, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `Bearer ${this.key}`,
							},
							body,
							signal: controller.signal,
							credentials: "omit",
							referrerPolicy: "no-referrer",
							// Server workers reject redirect: "error". With "manual" a
							// redirect is a 3xx status (or 0 in browsers), which drain()
							// already treats as a failed delivery.
							redirect: "manual",
						});
					})
					.then((response) => {
						const status = response.status;
						void response.body?.cancel().catch(() => {});
						return status;
					})
					.catch(() => 0),
				cancelled,
			]);
		} finally {
			clearTimeout(timer);
			if (this.controller === controller) {
				this.controller = undefined;
			}
		}
	}
	private async delay(ms: number): Promise<void> {
		const controller = new AbortController();
		this.controller = controller;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			controller.signal.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
		});
		if (this.controller === controller) {
			this.controller = undefined;
		}
	}
	public async teardown(
		options: { flush?: boolean } = {},
	): Promise<FlushResult> {
		const result = options.flush
			? await this.flush()
			: { sent: 0, dropped: this.queue.length + this.inFlight, pending: 0 };
		this.enabled = false;
		this.destroyed = true;
		this.clear();
		return {
			sent: result.sent,
			dropped: result.dropped + result.pending,
			pending: 0,
		};
	}

	private readonly flushTimeout: number;
	private readonly endpoint: string;
}
function sanitizeContext(context: EventContext): EventContext {
	const result: EventContext = {};
	if (context.page) {
		if (
			!context.page.path.startsWith("/") ||
			/[?#]/.test(context.page.path) ||
			context.page.path.length > 2048
		) {
			throw new Error("Page context requires a path without query or fragment");
		}
		result.page = { path: context.page.path };
		if (context.page.referrer) {
			const url = new URL(context.page.referrer);
			if (url.protocol === "https:" || url.protocol === "http:") {
				result.page.referrer = url.origin;
			}
		}
	}
	if (context.campaign) {
		const campaign: NonNullable<EventContext["campaign"]> = {};
		for (const key of [
			"source",
			"medium",
			"campaign",
			"term",
			"content",
		] as const) {
			const value = normalizeCampaignValue(context.campaign[key]);
			if (value) {
				campaign[key] = value;
			}
		}
		result.campaign = campaign;
	}
	if (
		typeof context.country === "string" &&
		/^[a-zA-Z]{2}$/.test(context.country)
	) {
		result.country = context.country.toUpperCase();
	}
	if (
		context.device &&
		["desktop", "mobile", "tablet", "unknown"].includes(context.device)
	) {
		result.device = context.device;
	}
	return result;
}
