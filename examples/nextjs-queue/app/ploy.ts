import type { Ploy } from "@meetploy/types";

export default {
	async message(event, _env, _ctx) {
		// eslint-disable-next-line no-console
		console.log("[ploy.ts] Received queue message:", {
			id: event.id,
			queue: event.queueName,
			payload: event.payload,
			attempt: event.attempt,
		});
	},
} satisfies Ploy<PloyEnv>;
