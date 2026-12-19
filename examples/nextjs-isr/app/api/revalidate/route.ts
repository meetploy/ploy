import { revalidateTag } from "next/cache";

import { hasRevalidateSecret } from "@/lib/isr";

export async function POST(request: Request) {
	if (!hasRevalidateSecret(request.headers.get("x-revalidate-secret"))) {
		return Response.json({ revalidated: false }, { status: 401 });
	}
	// expire: 0 makes the next request render fresh instead of serving the
	// tagged pages stale while they regenerate.
	revalidateTag("prices", { expire: 0 });
	return Response.json({ revalidated: true });
}
