"use client";

import { Copy } from "lucide-react";
import { useTheme } from "next-themes";
import { Highlight, themes } from "prism-react-renderer";
import { useState, useEffect } from "react";

import { Button } from "@/lib/components/button";
import { toast } from "@/lib/components/use-toast";
import { cn } from "@/lib/utils";

import type { Language } from "prism-react-renderer";
import type { CSSProperties } from "react";

const codeExamples = {
	config: {
		label: "ploy.yaml",
		language: "yaml",
		code: `# ploy.yaml - Configuration file
name: my-nextjs-app
runtime: nextjs

build:
  command: pnpm build
  output: .next

preview:
  enabled: true

env:
  DATABASE_URL: \${{ secrets.DATABASE_URL }}
  NODE_ENV: production`,
	},
	nextjs: {
		label: "Next.js App",
		language: "typescript",
		code: `// app/page.tsx
export default function Home() {
  return (
    <div>
      <h1>Welcome to Ploy</h1>
      <p>Deploy with git push</p>
    </div>
  )
}

// Deployed instantly with:
// git push origin main`,
	},
	worker: {
		label: "API Worker",
		language: "typescript",
		code: `// api/hello.ts - Cloudflare Workers syntax
export default {
  async fetch(request: Request) {
    return new Response(
      JSON.stringify({ message: "Hello from Ploy!" }),
      {
        headers: { "Content-Type": "application/json" }
      }
    )
  }
}`,
	},
	cli: {
		label: "CLI",
		language: "bash",
		code: `# Deploy with Ploy CLI
ploy deploy

# View deployments
ploy list

# Get deployment URL
ploy url

# View logs
ploy logs --tail`,
	},
	docker: {
		label: "Docker",
		language: "dockerfile",
		code: `# Dockerfile (optional)
FROM node:20-alpine

WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .

RUN npm run build
EXPOSE 3000
CMD ["npm", "start"]`,
	},
	env: {
		label: "Environment",
		language: "bash",
		code: `# .env.local
DATABASE_URL=postgresql://...
NEXT_PUBLIC_API_URL=https://api.example.com
SECRET_KEY=your-secret-key

# Secrets are encrypted and synced
# across all deployments`,
	},
};

export function CodeExample() {
	const [activeTab, setActiveTab] =
		useState<keyof typeof codeExamples>("config");
	const { resolvedTheme } = useTheme();
	const [mounted, setMounted] = useState(false);

	useEffect(() => {
		setMounted(true);
	}, []);

	const copyToClipboard = async (text: string, language: string) => {
		try {
			await navigator.clipboard.writeText(text);
			toast({
				title: "Copied to clipboard",
				description: `${language} snippet has been copied to your clipboard.`,
				duration: 3000,
			});
		} catch (err) {
			console.error("Failed to copy text: ", err);
			toast({
				title: "Copy failed",
				description: "Could not copy to clipboard. Please try again.",
				variant: "destructive",
				duration: 3000,
			});
		}
	};

	const currentExample = codeExamples[activeTab];

	return (
		<section className="py-20 border-b border-zinc-200 dark:border-zinc-800">
			<div className="container mx-auto px-4">
				<div className="max-w-4xl mx-auto">
					<h2 className="text-3xl font-bold tracking-tight mb-6 text-center text-zinc-900 dark:text-white">
						Simple Deployment
					</h2>

					<p className="text-zinc-600 dark:text-zinc-400 text-center mb-10">
						Configure once, deploy everywhere. From simple Next.js apps to
						complex API workers.
					</p>

					{/* Language Tabs */}
					<div className="mb-6">
						<div className="flex flex-wrap gap-2 justify-center">
							{Object.entries(codeExamples).map(([key, example]) => (
								<button
									key={key}
									onClick={() => setActiveTab(key as keyof typeof codeExamples)}
									className={`px-3 py-2 text-sm font-medium rounded-md transition-colors ${
										activeTab === key
											? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
											: "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
									}`}
								>
									{example.label}
								</button>
							))}
						</div>
					</div>

					{/* Code Block */}
					<div className="overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-800 shadow-sm">
						<div className="flex items-center justify-between bg-zinc-50 dark:bg-zinc-900 px-4 py-3 border-b border-zinc-200 dark:border-zinc-700">
							<span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
								{currentExample.label} Example
							</span>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-8 text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
								onClick={() =>
									copyToClipboard(currentExample.code, currentExample.label)
								}
							>
								<Copy className="h-4 w-4 mr-1" />
								Copy
							</Button>
						</div>

						<div className="relative bg-white dark:bg-zinc-950">
							<Highlight
								code={currentExample.code}
								language={currentExample.language as Language}
								theme={
									mounted && resolvedTheme === "dark"
										? themes.dracula
										: themes.github
								}
							>
								{({
									className,
									style,
									tokens,
									getLineProps,
									getTokenProps,
								}: {
									className: string;
									style: CSSProperties;
									tokens: any[];
									getLineProps: (props: any) => any;
									getTokenProps: (props: any) => any;
								}) => (
									<pre
										className={cn(
											"p-6 overflow-x-auto text-sm leading-relaxed font-mono max-h-96 overflow-y-auto",
											className,
										)}
										style={{
											...style,
											padding: 24,
											borderRadius: 0,
											overflowX: "auto",
										}}
									>
										{tokens.map((line: any, i: number) => {
											const lineProps = getLineProps({ line });
											return (
												<div key={i} {...lineProps}>
													{line.map((token: any, key: number) => {
														const tokenProps = getTokenProps({ token });
														return <span key={key} {...tokenProps} />;
													})}
												</div>
											);
										})}
									</pre>
								)}
							</Highlight>
						</div>
					</div>

					<p className="mt-6 text-center text-sm text-zinc-600 dark:text-zinc-400">
						Ploy handles building, deploying, and scaling your applications
						automatically with zero configuration required.
					</p>
				</div>
			</div>
		</section>
	);
}
