// eslint-disable-next-line import/order
import "./global.css";

import { RootProvider } from "fumadocs-ui/provider";
import { Inter } from "next/font/google";

import { ConfigProvider } from "@/lib/context";
import { PostHogProvider } from "@/lib/providers";

import type { Metadata } from "next";
import type { ReactNode } from "react";

const inter = Inter({
	subsets: ["latin"],
});

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	metadataBase: new URL("https://docs.meetploy.com"),
	title: "Ploy Docs",
	description:
		"Documentation for Ploy, the open serverless cloud: deploy apps and agents with databases, queues, cron, durable workflows, sandboxes, and AI built in.",
	icons: {
		icon: "/favicon/favicon.ico",
		apple: "/favicon/apple-touch-icon.png",
	},
	openGraph: {
		title: "Ploy Docs",
		description:
			"Documentation for Ploy, the open serverless cloud: deploy apps and agents with databases, queues, cron, durable workflows, sandboxes, and AI built in.",
		images: ["/opengraph.png"],
		type: "website",
	},
};

export default function Layout({ children }: { children: ReactNode }) {
	// Access environment variables directly on the server
	const posthogKey = process.env.POSTHOG_KEY ?? "";
	const posthogHost = process.env.POSTHOG_HOST ?? "";

	return (
		<html lang="en" className={inter.className} suppressHydrationWarning>
			<body className="flex flex-col min-h-screen">
				<ConfigProvider posthogKey={posthogKey} posthogHost={posthogHost}>
					<PostHogProvider>
						<RootProvider
							theme={{
								defaultTheme: "system",
							}}
						>
							{children}
						</RootProvider>
					</PostHogProvider>
				</ConfigProvider>
			</body>
		</html>
	);
}
