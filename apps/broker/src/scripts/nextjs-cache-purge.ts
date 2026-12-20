// Deletes every Next.js ISR key from the configured ISR database. Run it in
// the broker pod, which has the Redis connection and password in its env:
//
//   node dist/scripts/nextjs-cache-purge.js             # dry run: counts only
//   node dist/scripts/nextjs-cache-purge.js --execute   # deletes
//
// Connection: REDIS_HOST, REDIS_PORT, REDIS_PASSWORD; database:
// NEXTJS_CACHE_REDIS_DB (default 1). DB 0 is refused. Options:
// --batch=<n> (SCAN COUNT and UNLINK batch, default 500), --pause-ms=<n>
// (pause between batches, default 10). See docs/plans/nextjs-isr.md,
// "Operating the ISR cache".

import { pathToFileURL } from "node:url";

import { purgeNextjsCacheKeys } from "@/nextjs-cache-purge.js";
import { resolveNextjsCacheLimits } from "@/routes/nextjs-cache-scripts.js";
import { createNextjsCacheRedis } from "@/routes/nextjs-cache.js";

export interface PurgeArgs {
	dryRun: boolean;
	batchSize: number;
	pauseMs: number;
}

function nonNegativeInteger(raw: string, flag: string): number {
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${flag} must be a non-negative integer`);
	}
	return value;
}

export function parsePurgeArgs(argv: string[]): PurgeArgs {
	const args: PurgeArgs = { dryRun: true, batchSize: 500, pauseMs: 10 };
	for (const arg of argv) {
		if (arg === "--execute") {
			args.dryRun = false;
		} else if (arg === "--dry-run") {
			args.dryRun = true;
		} else if (arg.startsWith("--batch=")) {
			args.batchSize = Math.max(
				1,
				nonNegativeInteger(arg.slice("--batch=".length), "--batch"),
			);
		} else if (arg.startsWith("--pause-ms=")) {
			args.pauseMs = nonNegativeInteger(
				arg.slice("--pause-ms=".length),
				"--pause-ms",
			);
		} else {
			throw new Error(`Unknown argument ${arg}`);
		}
	}
	return args;
}

async function main(): Promise<void> {
	const args = parsePurgeArgs(process.argv.slice(2));
	const limits = resolveNextjsCacheLimits(process.env);
	// Throws for DB 0 before connecting.
	const redis = createNextjsCacheRedis({ ...limits, commandTimeoutMs: 5_000 });
	try {
		await redis.connect();
		const result = await purgeNextjsCacheKeys(redis, args);
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} finally {
		redis.disconnect();
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	// Exit explicitly once the output is flushed: the broker's logger and
	// instrumentation keep handles open that would hold the process.
	main().then(
		() => process.stdout.write("", () => process.exit(0)),
		(error: unknown) => {
			process.stderr.write(
				`nextjs-cache-purge: ${error instanceof Error ? error.message : String(error)}\n`,
				() => process.exit(1),
			);
		},
	);
}
