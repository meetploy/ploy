export { formatBytes } from "@meetploy/storybook";

/** Formats a duration in milliseconds, e.g. "<1ms", "42ms", "1.25s", "3.4h". */
export function formatMilliseconds(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) {
		return "N/A";
	}
	if (ms > 0 && ms < 1) {
		return "<1ms";
	}
	if (ms < 1000) {
		return `${ms.toFixed(0)}ms`;
	}
	if (ms < 60_000) {
		return `${(ms / 1000).toFixed(2)}s`;
	}
	if (ms < 3_600_000) {
		return `${(ms / 60_000).toFixed(1)}m`;
	}
	return `${(ms / 3_600_000).toFixed(1)}h`;
}
export function formatRevenueMinor(
	value: string | number,
	currency: string,
): string {
	const digits =
		new Intl.NumberFormat("en-US", {
			style: "currency",
			currency,
		}).resolvedOptions().maximumFractionDigits ?? 2;
	const minor = BigInt(value);
	const negative = minor < BigInt(0);
	const absolute = negative ? -minor : minor;
	const scale = BigInt(Math.pow(10, digits));
	const whole = (absolute / scale).toLocaleString("en-US");
	const fraction = digits
		? `.${(absolute % scale).toString().padStart(digits, "0")}`
		: "";
	return `${currency} ${negative ? "−" : ""}${whole}${fraction}`;
}
