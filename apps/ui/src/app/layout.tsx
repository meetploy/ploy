// eslint-disable-next-line import/order
import "./globals.css";

import { Providers } from "@/components/providers";
import { getConfig } from "@/lib/config-server";

import type { Metadata } from "next";
import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	metadataBase: new URL("https://doku.dev"),
	title: "Doku - Open Source Documentation Platform",
	description:
		"Create beautiful documentation sites with GitHub integration. Connect your repositories and automatically sync your .mdx files.",
	icons: {
		icon: "/favicon/favicon.ico?v=1",
	},
	openGraph: {
		title: "Doku - Open Source Documentation Platform",
		description:
			"Create beautiful documentation sites with GitHub integration. Connect your repositories and automatically sync your .mdx files.",
		images: ["/opengraph.png?v=1"],
		type: "website",
		url: "https://doku.dev",
	},
	twitter: {
		card: "summary_large_image",
		title: "Doku - Open Source Documentation Platform",
		description:
			"Create beautiful documentation sites with GitHub integration. Connect your repositories and automatically sync your .mdx files.",
		images: ["/opengraph.png?v=1"],
	},
};

export default function RootLayout({ children }: { children: ReactNode }) {
	const config = getConfig();

	return (
		<html lang="en" suppressHydrationWarning>
			<body className="min-h-screen font-sans antialiased">
				<Providers config={config}>{children}</Providers>
			</body>
		</html>
	);
}
