import { Inter } from "next/font/google";

// eslint-disable-next-line import/order
import "./globals.css";

import { Providers } from "@/components/providers";
import { getConfig } from "@/lib/config-server";

import type { Metadata } from "next";
import type { ReactNode } from "react";

const inter = Inter({
	subsets: ["latin"],
	variable: "--font-sans",
	display: "swap",
});

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	metadataBase: new URL("https://meetploy.com"),
	title: "Ploy",
	description:
		"Self-hostable Vercel alternative with full serverless powers. Push to deploy, auto PR previews, scale to 0, instant rollbacks, and more.",
	icons: {
		icon: "/favicon/favicon.ico?v=1",
	},
	openGraph: {
		title: "Ploy",
		description:
			"Self-hostable Vercel alternative with full serverless powers. Push to deploy, auto PR previews, scale to 0, instant rollbacks, and more.",
		images: ["/opengraph.png?v=1"],
		type: "website",
		url: "https://meetploy.com",
	},
	twitter: {
		card: "summary_large_image",
		title: "Ploy",
		description:
			"Self-hostable Vercel alternative with full serverless powers. Push to deploy, auto PR previews, scale to 0, instant rollbacks, and more.",
		images: ["/opengraph.png?v=1"],
	},
};

export default function RootLayout({ children }: { children: ReactNode }) {
	const config = getConfig();

	return (
		<html lang="en" suppressHydrationWarning>
			<body className={`${inter.variable} min-h-screen font-sans antialiased`}>
				<Providers config={config}>{children}</Providers>
			</body>
		</html>
	);
}
