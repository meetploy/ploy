"use client";

import { ArrowRight, Copy } from "lucide-react";
import Link from "next/link";
import { useTheme } from "next-themes";
import { Highlight, themes } from "prism-react-renderer";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/lib/components/button";
import { toast } from "@/lib/components/use-toast";
import { cn } from "@/lib/utils";

import type { Language, Token } from "prism-react-renderer";
import type { CSSProperties } from "react";

interface CodeSample {
	id: string;
	label: string;
	language: Language;
	code: string;
	featurePath: string;
}

const codeSamples: CodeSample[] = [
	{
		id: "db",
		label: "DB",
		language: "tsx",
		code: `export default {
  async fetch(request, env) {
    const { results } = await env.DB
      .prepare("SELECT * FROM users")
      .all();

    return Response.json({ users: results });
  },
};`,
		featurePath: "/features/database",
	},
	{
		id: "queue",
		label: "Queue",
		language: "tsx",
		code: `export default {
  async fetch(request, env) {
    await env.TASKS.send({
      task: "send-email",
      to: "user@example.com",
    });
    return Response.json({ queued: true });
  },

  async message(event) {
    console.log("Processing:", event.payload);
  },
};`,
		featurePath: "/features/queues",
	},
	{
		id: "workflows",
		label: "Workflows",
		language: "tsx",
		code: `export default {
  async fetch(request, env) {
    const { executionId } = await env.FLOW
      .trigger({ userId: "123" });
    return Response.json({ executionId });
  },

  workflows: {
    async onboarding({ input, step }) {
      await step.run("welcome", async () => {
        return { sent: true };
      });
    },
  },
};`,
		featurePath: "/features/workflows",
	},
	{
		id: "nextjs",
		label: "Next.js",
		language: "tsx",
		code: `export default function Page() {
  return (
    <main>
      <h1>Welcome to Ploy</h1>
      <p>
        Deploy your Next.js app with
        zero configuration.
      </p>
    </main>
  );
}`,
		featurePath: "/features/auto-deploys",
	},
	{
		id: "static",
		label: "Static",
		language: "tsx",
		code: `export default function App() {
  return (
    <div className="container">
      <h1>Static Site</h1>
      <p>
        Lightning fast static hosting
        with global CDN.
      </p>
    </div>
  );
}`,
		featurePath: "/features/static-sites",
	},
];

const AUTO_CYCLE_INTERVAL = 5000;

export function HeroCodeSamples() {
	const { resolvedTheme } = useTheme();
	const [mounted, setMounted] = useState(false);
	const [activeIndex, setActiveIndex] = useState(0);
	const [progress, setProgress] = useState(0);
	const progressRef = useRef<number>(0);
	const animationFrameRef = useRef<number>(0);
	const lastTimeRef = useRef<number>(0);
	const containerRef = useRef<HTMLDivElement>(null);
	const isPausedRef = useRef(false);

	useEffect(() => {
		setMounted(true);
	}, []);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) {
			return;
		}

		const handlePointerEnter = () => {
			isPausedRef.current = true;
		};
		const handlePointerLeave = () => {
			isPausedRef.current = false;
		};

		container.addEventListener("pointerenter", handlePointerEnter);
		container.addEventListener("pointerleave", handlePointerLeave);

		return () => {
			container.removeEventListener("pointerenter", handlePointerEnter);
			container.removeEventListener("pointerleave", handlePointerLeave);
		};
	}, []);

	const resetProgress = useCallback(() => {
		progressRef.current = 0;
		setProgress(0);
		lastTimeRef.current = 0;
	}, []);

	useEffect(() => {
		const animate = (timestamp: number) => {
			if (isPausedRef.current) {
				lastTimeRef.current = 0;
				animationFrameRef.current = requestAnimationFrame(animate);
				return;
			}

			if (!lastTimeRef.current) {
				lastTimeRef.current = timestamp;
			}

			const deltaTime = timestamp - lastTimeRef.current;
			lastTimeRef.current = timestamp;

			progressRef.current += deltaTime / AUTO_CYCLE_INTERVAL;
			setProgress(Math.min(progressRef.current, 1));

			if (progressRef.current >= 1) {
				setActiveIndex((prev) => (prev + 1) % codeSamples.length);
				resetProgress();
			}

			animationFrameRef.current = requestAnimationFrame(animate);
		};

		animationFrameRef.current = requestAnimationFrame(animate);

		return () => {
			if (animationFrameRef.current) {
				cancelAnimationFrame(animationFrameRef.current);
			}
		};
	}, [resetProgress]);

	const handleTabClick = (index: number) => {
		setActiveIndex(index);
		resetProgress();
	};

	const copyToClipboard = async (text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			toast({
				title: "Copied to clipboard",
				description: "Code snippet has been copied to your clipboard.",
				duration: 3000,
			});
		} catch {
			toast({
				title: "Copy failed",
				description: "Could not copy to clipboard. Please try again.",
				variant: "destructive",
				duration: 3000,
			});
		}
	};

	const activeSample = codeSamples[activeIndex];

	return (
		<div
			ref={containerRef}
			className="relative overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-800 shadow-sm bg-white dark:bg-zinc-950"
		>
			{/* Tab Headers */}
			<div className="flex border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50">
				{codeSamples.map((sample, index) => (
					<button
						key={sample.id}
						onClick={() => handleTabClick(index)}
						className={cn(
							"relative flex-1 px-3 py-2.5 text-sm font-medium transition-colors",
							"hover:bg-zinc-100 dark:hover:bg-zinc-800/50",
							"focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400",
							index === activeIndex
								? "text-zinc-900 dark:text-white"
								: "text-zinc-500 dark:text-zinc-400",
						)}
					>
						{sample.label}
						{/* Progress indicator */}
						<span
							className={cn(
								"absolute bottom-0 left-0 h-0.5 bg-zinc-900 dark:bg-white transition-all duration-75",
								index === activeIndex ? "opacity-100" : "opacity-0",
							)}
							style={{
								width: index === activeIndex ? `${progress * 100}%` : "0%",
							}}
						/>
					</button>
				))}
			</div>

			{/* Copy Button */}
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="absolute top-12 right-3 z-10 h-8 text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white bg-white/80 dark:bg-zinc-900/80 backdrop-blur-sm hover:bg-white dark:hover:bg-zinc-900"
				onClick={() => activeSample && copyToClipboard(activeSample.code)}
			>
				<Copy className="h-4 w-4 mr-1" />
				Copy
			</Button>

			{/* Code Content with Slide Animation */}
			<div className="relative overflow-hidden">
				<div
					className="flex transition-transform duration-300 ease-in-out"
					style={{
						transform: `translateX(-${activeIndex * 100}%)`,
					}}
				>
					{codeSamples.map((sample) => (
						<div key={sample.id} className="w-full flex-shrink-0">
							<Highlight
								code={sample.code}
								language={sample.language}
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
									tokens: Token[][];
									getLineProps: (input: {
										line: Token[];
										key?: React.Key;
									}) => React.HTMLAttributes<HTMLElement>;
									getTokenProps: (input: {
										token: Token;
										key?: React.Key;
									}) => React.HTMLAttributes<HTMLElement>;
								}) => (
									<pre
										className={cn(
											"py-4 overflow-x-auto text-sm leading-relaxed font-mono",
											className,
										)}
										style={{
											...style,
											borderRadius: 0,
											overflowX: "auto",
											minHeight: "280px",
										}}
									>
										{tokens.map((line, i: number) => {
											const lineProps = getLineProps({ line });
											return (
												<div key={i} {...lineProps} className="px-4">
													{line.map((token, key: number) => {
														const tokenProps = getTokenProps({
															token,
														});
														return <span key={key} {...tokenProps} />;
													})}
												</div>
											);
										})}
									</pre>
								)}
							</Highlight>
						</div>
					))}
				</div>
			</div>

			{/* Details Button */}
			{activeSample && (
				<div className="border-t border-zinc-200 dark:border-zinc-800 p-3 bg-zinc-50 dark:bg-zinc-900/50">
					<Button
						asChild
						variant="outline"
						size="sm"
						className="w-full text-sm"
					>
						<Link href={activeSample.featurePath}>
							Learn more
							<ArrowRight className="h-4 w-4 ml-2" />
						</Link>
					</Button>
				</div>
			)}
		</div>
	);
}
