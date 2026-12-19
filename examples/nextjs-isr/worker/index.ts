// Worker entry paired with the Next.js app. The builder bundles it as the
// deployment's handlers module, so `scheduled` receives the cron triggers
// declared in ploy.yaml.

import { revalidateTag } from "@meetploy/nextjs";

import {
	MODEL_LIST_HASH_KEY,
	MODEL_LIST_KEY,
	hashModelList,
} from "../lib/models";

import type { CacheBinding, ScheduledEvent } from "@meetploy/types";

interface Env {
	MODELS: CacheBinding;
}

export default {
	async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
		const hash = await hashModelList(
			(await env.MODELS.get(MODEL_LIST_KEY)) ?? "",
		);
		if (hash === (await env.MODELS.get(MODEL_LIST_HASH_KEY))) {
			return;
		}
		// /prices caches its data with the `prices` tag, so its next request
		// renders fresh. The hash is kept only once that worked, so a failed
		// revalidation is retried on the next tick.
		if (await revalidateTag("prices")) {
			await env.MODELS.set(MODEL_LIST_HASH_KEY, hash);
		}
	},
};
