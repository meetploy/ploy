import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { RootProvider } from "fumadocs-ui/provider";

import { source } from "@/lib/source";

// eslint-disable-next-line import/order
import "fumadocs-ui/style.css";
import "./global.css";

import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en" suppressHydrationWarning>
			<body>
				<RootProvider>
					<DocsLayout tree={source.pageTree} nav={{ title: "Documentation" }}>
						{children}
					</DocsLayout>
				</RootProvider>
			</body>
		</html>
	);
}
