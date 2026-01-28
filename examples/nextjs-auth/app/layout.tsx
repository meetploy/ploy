"use client";

import { AuthProvider } from "@meetploy/auth-react";

import type { ReactNode } from "react";

import "./globals.css";

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en" suppressHydrationWarning>
			<head>
				<title>Next.js Auth Example</title>
				<meta
					name="description"
					content="Example Next.js app with Ploy Auth"
				/>
			</head>
			<body>
				<AuthProvider>{children}</AuthProvider>
			</body>
		</html>
	);
}
