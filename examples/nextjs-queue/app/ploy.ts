import type {
	ExecutionContext,
	Ploy,
	QueueMessageEvent,
} from "@meetploy/types";

export default {
	async message(
		event: QueueMessageEvent,
		_env: PloyEnv,
		_ctx: ExecutionContext,
	): Promise<void> {
		// eslint-disable-next-line no-console
		console.log("[ploy.ts] Received queue message:", {
			id: event.id,
			queue: event.queueName,
			payload: event.payload,
			attempt: event.attempt,
		});
	},
} satisfies Ploy<PloyEnv>;
