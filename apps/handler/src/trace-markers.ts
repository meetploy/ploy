import { channel } from "node:diagnostics_channel";

import type { TraceEvent } from "@meetploy/shared";

/** Why a request failed whose request logs are not "full". */
export const REQUEST_FAILURE_MARKER = "__ployRequestFailure";

const CHANNEL = "ploy:handler";
const markers = channel(CHANNEL);

/**
 * Tells the tail something about the current request. Unlike a console line,
 * the runtime does not also write it to the container's output, where it would
 * name the project of every request together with its time.
 */
export function announceToTail(marker: Record<string, unknown>): void {
	markers.publish(marker);
}

/** The marker with `key` that the handler announced while it served `event`. */
export function findTailMarker(
	event: TraceEvent,
	key: string,
): Record<string, unknown> | undefined {
	return event.diagnosticsChannelEvents?.find(
		(entry): entry is { channel: string; message: Record<string, unknown> } =>
			entry.channel === CHANNEL &&
			typeof entry.message === "object" &&
			entry.message !== null &&
			key in entry.message,
	)?.message;
}
