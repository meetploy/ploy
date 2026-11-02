import { HTTPException } from "hono/http-exception";

import type { MiddlewareHandler } from "hono";

export function boundedAnalyticsBody(maxBytes: number): MiddlewareHandler {
	return async (c, next) => {
		if (
			c.req.method === "GET" ||
			c.req.method === "OPTIONS" ||
			!c.req.raw.body
		) {
			await next();
			return;
		}
		if (
			c.req.header("Content-Encoding") &&
			!/^identity$/i.test(c.req.header("Content-Encoding") ?? "")
		) {
			throw new HTTPException(415, {
				message: "Compressed analytics request bodies are not supported",
			});
		}
		const reader = c.req.raw.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		const read = async () => {
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}
					total += value.byteLength;
					if (total > maxBytes) {
						throw new HTTPException(413, {
							message: `Analytics request exceeds ${maxBytes} bytes`,
						});
					}
					chunks.push(value);
				}
				const bytes = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					bytes.set(chunk, offset);
					offset += chunk.byteLength;
				}
				return bytes.buffer;
			} catch (error) {
				void reader.cancel().catch(() => {});
				throw error;
			} finally {
				reader.releaseLock();
			}
		};
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timeout = setTimeout(
				() =>
					reject(
						new HTTPException(408, {
							message: "Analytics request body timed out",
						}),
					),
				5000,
			);
			timeout.unref();
		});
		try {
			const bytes = await Promise.race([read(), deadline]);
			const headers = new Headers(c.req.raw.headers);
			headers.delete("Content-Length");
			c.req.raw = new Request(c.req.raw, { body: bytes, headers });
		} catch (error) {
			void reader.cancel().catch(() => {});
			throw error;
		} finally {
			if (timeout) {
				clearTimeout(timeout);
			}
		}
		await next();
	};
}
