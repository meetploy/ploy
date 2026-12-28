import { revalidateTag } from "next/cache";

import { hasRevalidateSecret } from "@/lib/isr";

const TAG_PATTERN = /^[a-z0-9-]{1,64}$/;

// Revalidates the `prices` tag, or `?tag=<name>` for another one. If the
// platform cannot apply the revalidation, Ploy answers 503 instead of this
// response, so the caller knows to retry.
export async function POST(request: Request) {
	if (!hasRevalidateSecret(request.headers.get("x-revalidate-secret"))) {
		return Response.json({ revalidated: false }, { status: 401 });
	}
	const tag = new URL(request.url).searchParams.get("tag") ?? "prices";
	if (!TAG_PATTERN.test(tag)) {
		return Response.json({ revalidated: false }, { status: 400 });
	}
	// expire: 0 makes the next request render fresh instead of serving the
	// tagged pages stale while they regenerate.
	revalidateTag(tag, { expire: 0 });
	return Response.json({ revalidated: true });
}
