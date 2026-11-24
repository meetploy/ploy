import { requireActiveUser } from "@/lib/require-active-user";

import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

export default async function ProjectLayout({
	children,
}: {
	children: ReactNode;
}) {
	await requireActiveUser();

	return await children;
}
