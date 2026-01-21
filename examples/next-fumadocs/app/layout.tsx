/* eslint-disable import/order */
import "./global.css";

import { RootProvider } from "fumadocs-ui/provider/next";

import type { Metadata } from "next";
import type { ReactNode } from "react";
/* eslint-enable import/order */

export const metadata: Metadata = {
	title: "Next Fumadocs Example",
	description: "A simple Fumadocs documentation site",
};

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en" suppressHydrationWarning>
			<body>
				<RootProvider
					theme={{
						defaultTheme: "system",
						attribute: "class",
					}}
				>
					{children}
				</RootProvider>
			</body>
		</html>
	);
}
