import { vi } from "vitest";

import type * as NodeServer from "@hono/node-server";

/**
 * Runs the DB service in this process on a port the system chooses, and
 * returns its URL. The service reads `PORT=0` as unset, so the port is set
 * where it starts to listen.
 */
export async function startDbService(): Promise<string> {
	let reportPort: (port: number) => void;
	const port = new Promise<number>((resolve) => (reportPort = resolve));
	vi.doMock("@hono/node-server", async (importOriginal) => {
		const actual = await importOriginal<typeof NodeServer>();
		const serve: typeof actual.serve = (options, onListening) =>
			actual.serve({ ...options, port: 0 }, (info) => {
				onListening?.(info);
				reportPort(info.port);
			});
		return { ...actual, serve };
	});
	await import("../src/serve.js");
	return `http://127.0.0.1:${String(await port)}`;
}
