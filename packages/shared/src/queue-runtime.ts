export const QUEUE_RUNTIME_CODE = `
interface QueueSendResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

interface QueueBatchSendResult {
  success: boolean;
  messageIds?: string[];
  error?: string;
}

interface Queue<T = unknown> {
  send: (payload: T, options?: { delaySeconds?: number }) => Promise<QueueSendResult>;
  sendBatch: (messages: Array<{ payload: T; delaySeconds?: number }>) => Promise<QueueBatchSendResult>;
}

export function initializeQueue<T = unknown>(queueName: string, serviceUrl: string): Queue<T> {
  return {
    async send(payload: T, options?: { delaySeconds?: number }): Promise<QueueSendResult> {
      const response = await fetch(serviceUrl + "/queue/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          queueName,
          payload,
          delaySeconds: options?.delaySeconds,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return { success: false, error: "Queue send failed: " + errorText };
      }

      return await response.json();
    },

    async sendBatch(messages: Array<{ payload: T; delaySeconds?: number }>): Promise<QueueBatchSendResult> {
      const response = await fetch(serviceUrl + "/queue/batch-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          queueName,
          messages,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return { success: false, error: "Queue batch send failed: " + errorText };
      }

      return await response.json();
    },
  };
}
`;
