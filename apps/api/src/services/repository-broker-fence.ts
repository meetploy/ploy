import { AsyncLocalStorage } from "node:async_hooks";

import { drizzle } from "drizzle-orm/node-postgres";

import { db as sharedDatabase, pool, relations } from "@meetploy/db";

type Database = Omit<typeof sharedDatabase, "$client">;
const current = new AsyncLocalStorage<{
	brokerId: string;
	database: Database;
	signal: AbortSignal;
}>();
export const db: Database = new Proxy(sharedDatabase, {
	get(target, key) {
		const database = current.getStore()?.database ?? target;
		const value = Reflect.get(database, key);
		return typeof value === "function" ? value.bind(database) : value;
	},
});
export async function withRepositoryBrokerConnection<T>(
	brokerId: string,
	callback: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const active = current.getStore();
	if (active) {
		if (active.brokerId !== brokerId) {
			throw new Error("Cross-broker publication connections are not supported");
		}
		return await callback(active.signal);
	}
	const client = await pool.connect();
	const controller = new AbortController();
	const disconnected = () =>
		controller.abort(
			new Error(
				"Publication fence connection lost; external outcome requires reconciliation",
			),
		);
	client.on("error", disconnected);
	client.on("end", disconnected);
	try {
		return await current.run(
			{
				brokerId,
				database: drizzle({ client, relations }),
				signal: controller.signal,
			},
			() => callback(controller.signal),
		);
	} finally {
		client.removeListener("error", disconnected);
		client.removeListener("end", disconnected);
		client.release(controller.signal.aborted);
	}
}
