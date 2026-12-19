"use server";

import { revalidateTag } from "next/cache";

import { hasRevalidateSecret } from "@/lib/isr";

// The server action twin of POST /api/revalidate.
export async function revalidatePricesAction(formData: FormData) {
	const secret = formData.get("secret");
	if (!hasRevalidateSecret(typeof secret === "string" ? secret : null)) {
		return;
	}
	revalidateTag("prices", { expire: 0 });
}
