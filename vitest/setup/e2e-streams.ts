import { streamsRedisClient } from "../../packages/cache/src/index.js";

async function latestStreamEntries<T>(
	stream: string,
	count: number,
): Promise<T[]> {
	const entries = await streamsRedisClient.xrevrange(
		stream,
		"+",
		"-",
		"COUNT",
		count,
	);
	return entries.flatMap(([, fields]) => {
		const index = fields.indexOf("data");
		return index === -1 ? [] : [JSON.parse(fields[index + 1]) as T];
	});
}

/** Polls a Redis log stream until an entry matches or the timeout passes. */
export async function waitForStreamEntry<T>(
	stream: string,
	matches: (entry: T) => boolean,
	timeoutMs = 20000,
): Promise<T | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const entry = (await latestStreamEntries<T>(stream, 500)).find(matches);
		if (entry) {
			return entry;
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return undefined;
}
