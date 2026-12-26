import { formatDuration } from "@meetploy/storybook";

/** With request logs off, a finished run has only full hours and no duration. */
export function runDuration(run: {
	startedAt: string | null;
	completedAt: string | null;
	durationMs: number | null;
}): string {
	return run.startedAt && run.completedAt && run.durationMs === null
		? "Off"
		: formatDuration(run.durationMs);
}
