"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";

const LOG_SOURCES = ["all", "runtime", "request"] as const;
const TIME_RANGES = [
	"30s",
	"1m",
	"2m",
	"5m",
	"30m",
	"1h",
	"4h",
	"12h",
	"24h",
	"7d",
	"30d",
] as const;
const RUNTIME_LOG_LEVELS = [
	"log",
	"warn",
	"error",
	"info",
	"debug",
	"trace",
] as const;

export type LogSource = (typeof LOG_SOURCES)[number];
export type LogTimeRange = (typeof TIME_RANGES)[number];
export type RuntimeLogLevel = (typeof RUNTIME_LOG_LEVELS)[number];

function oneOf<T extends string>(
	values: readonly T[],
	value: string | null,
): T | undefined {
	return values.find((v) => v === value);
}

/**
 * Keeps the logs view (source, filters, live updates, trace and cause filters)
 * in the URL so a refresh or shared link restores the same view.
 */
export function useLogsQueryParams() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();

	const update = useCallback(
		(updates: Record<string, string | null>) => {
			const params = new URLSearchParams(searchParams.toString());
			for (const [key, value] of Object.entries(updates)) {
				if (value === null) {
					params.delete(key);
				} else {
					params.set(key, value);
				}
			}
			const query = params.toString();
			router.replace(query ? `${pathname}?${query}` : pathname, {
				scroll: false,
			});
		},
		[searchParams, router, pathname],
	);

	return {
		source: oneOf(LOG_SOURCES, searchParams.get("source")) ?? "all",
		setSource: (value: LogSource) => {
			update({ source: value === "all" ? null : value });
		},
		timeRange: oneOf(TIME_RANGES, searchParams.get("range")),
		setTimeRange: (value: LogTimeRange | undefined) => {
			update({ range: value ?? null });
		},
		deploymentId: searchParams.get("deployment") ?? "",
		setDeploymentId: (value: string) => {
			update({ deployment: value || null });
		},
		level: oneOf(RUNTIME_LOG_LEVELS, searchParams.get("level")),
		setLevel: (value: RuntimeLogLevel | undefined) => {
			update({ level: value ?? null });
		},
		liveUpdates: searchParams.get("live") !== "0",
		setLiveUpdates: (value: boolean) => {
			update({ live: value ? null : "0" });
		},
		traceId: searchParams.get("trace") ?? undefined,
		setTraceId: (value: string | undefined) => {
			update({ trace: value ?? null });
		},
		cause: searchParams.get("cause") ?? "all",
		setCause: (value: string) => {
			update({ cause: value === "all" ? null : value });
		},
		update,
	};
}
