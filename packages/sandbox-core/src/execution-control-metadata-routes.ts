import { Hono } from "hono";

import { ExecutionAuthorityError } from "./execution-authority.js";
import { EXECUTION_CONTROL_METADATA_PATH } from "./execution-control-metadata-client.js";
import { readExecutionControlPin } from "./execution-control-metadata-service.js";

import type { ExecutionControlMetadataServiceOptions } from "./execution-control-metadata-service.js";

/** Unmounted backend read router. Signed Source identity is verified by the actual persisted reader. */
export function createExecutionControlMetadataRoutes(
	options: ExecutionControlMetadataServiceOptions,
): Hono {
	const routes = new Hono();
	routes.post(EXECUTION_CONTROL_METADATA_PATH, async (context) => {
		context.header("Cache-Control", "no-store");
		const clock = options.clock ?? Date.now,
			monotonic = options.monotonic ?? (() => performance.now());
		const wallStart = clock(),
			start = monotonic();
		let closed = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const reader = context.req.raw.body?.getReader();
		const invalid = (): never => {
			closed = true;
			throw new ExecutionAuthorityError("EXECUTION_CONTROL_METADATA_INVALID");
		};
		const checkTime = () => {
			const now = clock(),
				elapsed = monotonic() - start;
			if (
				closed ||
				!Number.isSafeInteger(wallStart) ||
				!Number.isSafeInteger(now) ||
				now < wallStart ||
				now - wallStart >= 30000 ||
				!Number.isFinite(elapsed) ||
				elapsed < 0 ||
				elapsed >= 30000
			) {
				return invalid();
			}
		};
		try {
			const operation = (async () => {
				const chunks: Buffer[] = [];
				let bytes = 0;
				if (!reader) {
					return invalid();
				}
				for (;;) {
					const next = await reader.read();
					checkTime();
					if (next.done) {
						break;
					}
					bytes += next.value.byteLength;
					if (bytes > 65536) {
						return invalid();
					}
					chunks.push(Buffer.from(next.value));
				}
				const raw = new TextDecoder("utf-8", { fatal: true }).decode(
					Buffer.concat(chunks),
				);
				checkTime();
				const result = await readExecutionControlPin(raw, {
					...options,
					requestWindow: { wallStart, monotonicStart: start },
				});
				checkTime();
				return result;
			})();
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					closed = true;
					void reader?.cancel().catch(() => undefined);
					reject(
						new ExecutionAuthorityError(
							"EXECUTION_CONTROL_METADATA_UNAVAILABLE",
						),
					);
				}, 30000);
			});
			const result = await Promise.race([operation, timeout]);
			checkTime();
			return context.json(result);
		} catch (error) {
			return context.json(
				{
					code:
						error instanceof ExecutionAuthorityError &&
						error.code === "EXECUTION_CONTROL_METADATA_UNAVAILABLE"
							? "EXECUTION_CONTROL_METADATA_UNAVAILABLE"
							: "EXECUTION_CONTROL_METADATA_INVALID",
				},
				503,
			);
		} finally {
			closed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			void reader?.cancel().catch(() => undefined);
			reader?.releaseLock();
		}
	});
	return routes;
}
