/** The model list, as the app's admin route stores it in the MODELS cache. */
export const MODEL_LIST_KEY = "model-list";

/** The hash of the model list the cron last revalidated prices for. */
export const MODEL_LIST_HASH_KEY = "model-list-hash";

export async function hashModelList(models: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(models),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
