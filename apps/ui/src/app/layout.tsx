import { Inter } from "next/font/google";

// eslint-disable-next-line import/order
import "./globals.css";

import { Providers } from "@/components/providers";
import { getConfig } from "@/lib/config-server";
import { SITE_DESCRIPTION, SITE_TITLE } from "@/lib/seo";

import type { Metadata } from "next";
import type { ReactNode } from "react";

const inter = Inter({
	subsets: ["latin"],
	variable: "--font-sans",
	display: "swap",
});

export const dynamic = "force-dynamic";

const title = SITE_TITLE;
const description = SITE_DESCRIPTION;

/**
 * Search Console and Bing Webmaster Tools ownership tokens. Set them in the
 * UI's environment to verify the site with the HTML-tag method; unset, no tag
 * is rendered.
 */
const googleVerification = process.env.GOOGLE_SITE_VERIFICATION;
const bingVerification = process.env.BING_SITE_VERIFICATION;

export const metadata: Metadata = {
	metadataBase: new URL("https://meetploy.com"),
	title,
	description,
	verification: {
		...(googleVerification ? { google: googleVerification } : {}),
		...(bingVerification
			? { other: { "msvalidate.01": bingVerification } }
			: {}),
	},
	icons: {
		icon: "/favicon/favicon.ico?v=1",
	},
	openGraph: {
		title,
		description,
		images: ["/opengraph.png?v=1"],
		type: "website",
		url: "https://meetploy.com",
	},
	twitter: {
		card: "summary_large_image",
		title,
		description,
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
