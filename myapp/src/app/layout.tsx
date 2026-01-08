import "./globals.css";

import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "MyApp",
	description: "MyApp with Ploy authentication",
};

export default function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html lang="en">
			<body className="antialiased">{children}</body>
		</html>
	);
}
