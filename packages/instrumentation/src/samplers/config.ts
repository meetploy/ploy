import {
	AlwaysOnSampler,
	TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace-base";

import { createLogger } from "@meetploy/logger";

import type { Sampler } from "@opentelemetry/sdk-trace-base";

const logger = createLogger({ name: "instrumentation" });

export function getSamplerConfig() {
	const sampleRate = process.env.OTEL_SAMPLE_RATE;

	// Create normal sampler
	let normalSampler: Sampler;
	let normalDescription: string;

	if (sampleRate === undefined) {
		normalSampler = new AlwaysOnSampler();
		normalDescription = "100% (always on)";
	} else {
		const rate = parseFloat(sampleRate);
		if (isNaN(rate) || rate < 0 || rate > 1) {
			logger.warn(
				`Invalid OTEL_SAMPLE_RATE value "${sampleRate}", using 100% sampling`,
			);
			normalSampler = new AlwaysOnSampler();
			normalDescription = "100% (always on, invalid rate specified)";
		} else if (rate === 1) {
			normalSampler = new AlwaysOnSampler();
			normalDescription = "100% (always on)";
		} else if (rate === 0) {
			normalSampler = new TraceIdRatioBasedSampler(rate);
			normalDescription = "0% (never sample)";
		} else {
			normalSampler = new TraceIdRatioBasedSampler(rate);
			normalDescription = `${String(Math.round(rate * 100))}% (ratio-based)`;
		}
	}

	return {
		sampler: normalSampler,
		description: normalDescription,
	};
}
