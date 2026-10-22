import { noindexMetadata } from "@/lib/seo";

import type { ReactNode } from "react";

export const metadata = noindexMetadata("Log in");

export default function Layout({ children }: { children: ReactNode }) {
	return children;
}
