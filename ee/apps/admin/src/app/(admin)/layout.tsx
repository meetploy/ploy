import { AdminShell } from "@/components/admin-shell";
import { requireAdmin } from "@/lib/require-admin";

import type { ReactNode } from "react";

export default async function AdminLayout({
	children,
}: {
	children: ReactNode;
}) {
	const user = await requireAdmin();

	return <AdminShell email={user.email}>{children}</AdminShell>;
}
