import { createServer } from "node:http";

export interface WaitUntilReceiverHit {
	body: string;
	method: string;
}

export interface WaitUntilReceiver {
	close: () => Promise<void>;
	hits: WaitUntilReceiverHit[];
	url: string;
	waitForHit: (timeoutMs?: number) => Promise<WaitUntilReceiverHit>;
}

export async function createWaitUntilReceiver(): Promise<WaitUntilReceiver> {
	const hits: WaitUntilReceiverHit[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", () => {
			hits.push({
				body,
				method: request.method ?? "GET",
			});
			response.writeHead(204);
			response.end();
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});

	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("WaitUntil receiver did not expose a TCP port");
	}

	return {
		async close() {
			await new Promise<void>((resolve, reject) => {
				server.close((error) => {
					if (error) {
						reject(error);
						return;
					}
					resolve();
				});
			});
		},
		hits,
		url: `http://127.0.0.1:${String(address.port)}/wait-until`,
		async waitForHit(timeoutMs = 5000) {
			const startedAt = Date.now();
			while (Date.now() - startedAt < timeoutMs) {
				const hit = hits[0];
				if (hit) {
					return hit;
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}

			throw new Error(
				`Timed out waiting ${String(timeoutMs)}ms for waitUntil callback`,
			);
		},
	};
}
