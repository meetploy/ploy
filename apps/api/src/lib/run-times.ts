import { fullHour } from "@meetploy/shared";

/**
 * How long a run took. A run of a project with request logs off has only full
 * hours, which say nothing about that.
 */
export function runDurationMs(
	startedAt: Date | null,
	completedAt: Date | null,
): number | null {
	if (!startedAt || !completedAt) {
		return null;
	}
	const rounded = [startedAt, completedAt].every(
		(time) => time.getTime() === fullHour(time).getTime(),
	);
	return rounded ? null : completedAt.getTime() - startedAt.getTime();
}

/**
 * A filter for the time of runs since `time`. It includes the full hour that
 * `time` is in, which is all that is stored with request logs off.
 */
export function runsSince(time: Date) {
	return { OR: [{ gte: time }, { eq: fullHour(time) }] };
}
