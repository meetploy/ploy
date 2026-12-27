import { z } from "zod";

import type { SandboxResourceRecord } from "@meetploy/shared";

const BYTES_PER_GB = 1024 ** 3;

// Every field stands alone: one that is missing or odd is "not known", and the
// others still count.
const wholeNumber = z.int().nonnegative();
const usageAnswer = z
	.object({
		peakMemoryBytes: wholeNumber.nullish().catch(undefined),
		oomKills: wholeNumber.optional().catch(undefined),
	})
	.catch({});
const sandboxAnswer = z
	.object({
		sandbox: z.object({
			memoryGB: wholeNumber
				.max(Number.MAX_SAFE_INTEGER / BYTES_PER_GB)
				.optional()
				.catch(undefined),
			lastReboot: z
				.object({
					at: z.iso.datetime({ offset: true }),
					reason: z.string(),
				})
				.nullish()
				.catch(undefined),
		}),
	})
	.catch({ sandbox: {} });

/**
 * The numbers in Boat's answers to `GET /sandboxes/{id}/usage` and
 * `GET /sandboxes/{id}`, `undefined` for a read that failed. Nothing else of
 * the answers gets out: they hold names, costs, links with secrets and texts.
 */
export function toResourceRecord(
	usage: unknown,
	info: unknown,
): SandboxResourceRecord {
	const { peakMemoryBytes, oomKills } = usageAnswer.parse(usage);
	const { memoryGB, lastReboot } = sandboxAnswer.parse(info).sandbox;
	return {
		...(memoryGB === undefined ? {} : { memoryBytes: memoryGB * BYTES_PER_GB }),
		...(peakMemoryBytes === undefined ? {} : { peakMemoryBytes }),
		...(oomKills === undefined ? {} : { memoryKills: oomKills }),
		...(lastReboot === undefined
			? {}
			: {
					lastRestart: lastReboot && {
						at: Date.parse(lastReboot.at),
						crashed: lastReboot.reason.startsWith("crash"),
					},
				}),
	};
}
