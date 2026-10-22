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
	title: "Ploy Admin",
	description: "Admin dashboard for the Ploy instance.",
	robots: {
		index: false,
		follow: false,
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
