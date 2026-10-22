import type { BuildLogLevel } from "@meetploy/shared/build-enums";

type LogSink = (
	deploymentId: string,
	level: BuildLogLevel,
	message: string,
	command?: string,
) => void;
let sink: LogSink = () => undefined;
export function setBuildLogSink(value: LogSink): void {
	sink = value;
}
export const addLogEntry: LogSink = (...args) => sink(...args);
