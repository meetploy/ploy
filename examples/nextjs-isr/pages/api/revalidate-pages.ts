import { hasRevalidateSecret } from "@/lib/isr";

import type { NextApiRequest, NextApiResponse } from "next";

export default async function handler(
	req: NextApiRequest,
	res: NextApiResponse,
) {
	const secret = req.headers["x-revalidate-secret"];
	if (
		req.method !== "POST" ||
		!hasRevalidateSecret(typeof secret === "string" ? secret : undefined)
	) {
		res.status(401).json({ revalidated: false });
		return;
	}
	try {
		await res.revalidate("/pages-isr");
		res.json({ revalidated: true });
	} catch (error) {
		res.status(500).json({
			revalidated: false,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
