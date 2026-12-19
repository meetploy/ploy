
import { hasRevalidateSecret } from "@/lib/isr";
import { MODEL_LIST_KEY } from "@/lib/models";

import { getPloyContext } from "@meetploy/nextjs";

import type { CacheBinding } from "@meetploy/types";

// Replaces the model list. The cron in worker/index.ts notices the change on
// its next tick and revalidates the `prices` tag.
export async function PUT(request: Request) {
	if (!hasRevalidateSecret(request.headers.get("x-revalidate-secret"))) {
		return Response.json({ updated: false }, { status: 401 });
	}
	const { env } = getPloyContext();
	await (env.MODELS as CacheBinding).set(MODEL_LIST_KEY, await request.text());
	return Response.json({ updated: true });
}
