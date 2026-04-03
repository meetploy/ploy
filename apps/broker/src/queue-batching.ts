export interface QueueDeliveryMessage {
	id: string;
	availableAt: Date | string;
	deploymentHost: string | null;
	queueId: string;
	sourceProjectId: string | null;
	batchMaxItems?: number;
	batchMaxWaitMs?: number;
}

export interface QueueDeliveryPlan<TMessage extends QueueDeliveryMessage> {
	deliveries: TMessage[][];
	release: TMessage[];
}

export function buildQueueDeliveryPlan<TMessage extends QueueDeliveryMessage>(
	messages: TMessage[],
	now = new Date(),
): QueueDeliveryPlan<TMessage> {
	const deliveries: TMessage[][] = [];
	const release: TMessage[] = [];
	const groups = new Map<string, TMessage[]>();

	for (const message of messages) {
		const key = [
			message.deploymentHost ?? "",
			message.queueId,
			message.sourceProjectId ?? "",
			message.batchMaxItems ?? "",
			message.batchMaxWaitMs ?? "",
		].join(":");
		const group = groups.get(key);
		if (group) {
			group.push(message);
		} else {
			groups.set(key, [message]);
		}
	}

	for (const group of groups.values()) {
		const [firstMessage] = group;
		const maxItems = firstMessage?.batchMaxItems;
		const maxWaitMs = firstMessage?.batchMaxWaitMs;
		const isBatchingEnabled = maxItems !== undefined || maxWaitMs !== undefined;

		if (!isBatchingEnabled) {
			for (const message of group) {
				deliveries.push([message]);
			}
			continue;
		}

		let nextIndex = 0;
		if (maxItems !== undefined) {
			while (group.length - nextIndex >= maxItems) {
				deliveries.push(group.slice(nextIndex, nextIndex + maxItems));
				nextIndex += maxItems;
			}
		}

		const remainingMessages = group.slice(nextIndex);
		if (remainingMessages.length === 0) {
			continue;
		}

		const oldestAvailableAt = remainingMessages[0]?.availableAt;
		const waitedMs =
			now.getTime() -
			(oldestAvailableAt instanceof Date
				? oldestAvailableAt.getTime()
				: new Date(oldestAvailableAt ?? now).getTime());

		if (maxWaitMs !== undefined && waitedMs >= maxWaitMs) {
			deliveries.push(remainingMessages);
		} else {
			release.push(...remainingMessages);
		}
	}

	return { deliveries, release };
}
