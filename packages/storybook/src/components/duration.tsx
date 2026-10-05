"use client";

import { useEffect, useState } from "react";

import { cn } from "@/lib/utils";

export interface DurationProps {
	/** When the measured period started (ISO string, Date object, or numeric timestamp) */
	start: string | Date | number | null | undefined;
	/** When it ended; omit/null while it is still running */
	end?: string | Date | number | null;
	/** Keep counting up from `start` when there is no `end` yet */
	live?: boolean;
	/** Additional CSS classes */
	className?: string;
}

function toDate(value: string | Date | number): Date {
	if (typeof value === "number") {
		// If timestamp is in seconds (< year 2100 in ms), convert to ms
		return new Date(value < 10000000000 ? value * 1000 : value);
	}
	return new Date(value);
}

/**
 * Format a millisecond span as a compact duration, e.g. `45s`, `1m 24s`, `2h 5m`
 */
export function formatDurationShort(milliseconds: number): string {
	const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;

	if (hours > 0) {
		return `${String(hours)}h ${String(minutes)}m`;
	}
	if (minutes > 0) {
		return `${String(minutes)}m ${String(seconds)}s`;
	}
	return `${String(seconds)}s`;
}

/**
 * Displays how long something took. While `end` is missing and `live` is set,
 * it counts up from `start` every second.
 */
export function Duration({
	start,
	end,
	live = false,
	className,
}: DurationProps) {
	const [, setTick] = useState(0);
	const isRunning = !end && live;

	useEffect(() => {
		if (!isRunning) {
			return;
		}

		const interval = setInterval(() => {
			setTick((t) => t + 1);
		}, 1000);

		return () => {
			clearInterval(interval);
		};
	}, [isRunning]);

	if (!start || (!end && !live)) {
		return null;
	}

	const startDate = toDate(start);
	const endDate = end ? toDate(end) : new Date();
	const milliseconds = endDate.getTime() - startDate.getTime();

	if (Number.isNaN(milliseconds)) {
		return null;
	}

	return (
		<span className={cn("tabular-nums", className)}>
			{formatDurationShort(milliseconds)}
		</span>
	);
}
