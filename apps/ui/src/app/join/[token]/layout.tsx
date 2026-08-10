import { noindexMetadata } from "@/lib/seo";

import type { ReactNode } from "react";

export const metadata = noindexMetadata("Join organization");

export default function Layout({ children }: { children: ReactNode }) {
	return children;
}
