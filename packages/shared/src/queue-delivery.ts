/**
 * Reads why a queue message delivery failed, or `null` when the worker handled
 * the message. Matches the production broker: a non-2xx status, a body that is
 * not JSON, or a JSON body without a truthy `success` is a failure.
 */
export async function queueDeliveryError(
	response: Response,
): Promise<string | null> {
	const text = await response.text();
	if (!response.ok) {
		return `Handler returned ${String(response.status)}: ${text}`;
	}

	let result: unknown;
	try {
		result = JSON.parse(text);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return `Handler returned an invalid response: ${message}`;
	}

	if (typeof result === "object" && result !== null && "success" in result) {
		if (result.success) {
			return null;
		}
		if ("error" in result && typeof result.error === "string" && result.error) {
			return result.error;
		}
	}
	return "Message processing failed";
}
