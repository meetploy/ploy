'use client';

import Link from "next/link";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth-client";

export default function HomePage() {
	const { signIn } = useAuth();
	return (
		<div
			className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-violet-900"
		>
			<div className="container mx-auto px-4 py-16 text-center">
				<div className="mx-auto max-w-4xl">
					<h1 className="mb-6 text-5xl font-bold text-white">
						Beautiful Documentation
						<span
							className="bg-gradient-to-r from-purple-400 to-pink-400 bg-clip-text text-transparent"
						>
							{" "}
							Made Simple
						</span>
					</h1>

					<p className="mb-8 text-xl text-gray-300">
						Create stunning documentation sites with GitHub integration.
						Connect your repositories and automatically sync your .mdx files.
					</p>

					<div className="flex justify-center gap-4">
						<Button
							size="lg"
							className="bg-white text-gray-900 hover:bg-gray-100"
							onClick={() => signIn.social({ provider: "github" })}
						>
							<svg
								className="mr-2 h-5 w-5" fill="currentColor" viewBox="0 0 20 20"
							>
								<path
									fillRule="evenodd"
									d="M10 0C4.477 0 0 4.484 0 10.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0110 4.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.203 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.942.359.31.678.921.678 1.856 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0020 10.017C20 4.484 15.522 0 10 0z"
									clipRule="evenodd"
								/>
							</svg>
							Sign in with GitHub
						</Button>

						<Button
							variant="outline"
							size="lg"
							className="border-white text-white hover:bg-white hover:text-gray-900"
							asChild
						>
							<Link href="/demo">
								View Demo
							</Link>
						</Button>
					</div>

					<div className="mt-16 rounded-lg bg-white/10 p-8 backdrop-blur-sm">
						<h2 className="mb-4 text-2xl font-semibold text-white">
							Features
						</h2>
						<div className="grid grid-cols-1 gap-6 md:grid-cols-3">
							<div className="text-center">
								<div
									className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-full bg-purple-500"
								>
									<svg
										className="h-6 w-6 text-white" fill="none"
										stroke="currentColor" viewBox="0 0 24 24"
									>
										<path
											strokeLinecap="round" strokeLinejoin="round"
											strokeWidth={2}
											d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
										/>
									</svg>
								</div>
								<h3 className="mb-2 font-semibold text-white">MDX Support</h3>
								<p className="text-gray-300">Write documentation with MDX files
									for rich, interactive content.</p>
							</div>

							<div className="text-center">
								<div
									className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-full bg-purple-500"
								>
									<svg
										className="h-6 w-6 text-white" fill="currentColor"
										viewBox="0 0 20 20"
									>
										<path
											fillRule="evenodd"
											d="M10 0C4.477 0 0 4.484 0 10.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0110 4.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.203 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.942.359.31.678.921.678 1.856 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0020 10.017C20 4.484 15.522 0 10 0z"
											clipRule="evenodd"
										/>
									</svg>
								</div>
								<h3 className="mb-2 font-semibold text-white">GitHub
									Integration</h3>
								<p className="text-gray-300">Seamlessly sync your documentation
									from GitHub repositories.</p>
							</div>

							<div className="text-center">
								<div
									className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-full bg-purple-500"
								>
									<svg
										className="h-6 w-6 text-white" fill="none"
										stroke="currentColor" viewBox="0 0 24 24"
									>
										<path
											strokeLinecap="round" strokeLinejoin="round"
											strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z"
										/>
									</svg>
								</div>
								<h3 className="mb-2 font-semibold text-white">Fast &
									Beautiful</h3>
								<p className="text-gray-300">Lightning-fast documentation sites
									with beautiful, responsive layouts.</p>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
