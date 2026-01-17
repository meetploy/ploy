"use client";

import {
	ArrowRight,
	CheckCircle,
	Clock,
	Code,
	Copy,
	Globe,
	Loader2,
} from "lucide-react";
import Link from "next/link";
import { useTheme } from "next-themes";
import { Highlight, themes } from "prism-react-renderer";
import { useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import { toast } from "@/lib/components/use-toast";
import { cn } from "@/lib/utils";

import type { Language, Token } from "prism-react-renderer";
import type { CSSProperties } from "react";

interface FeatureSample {
	id: string;
	label: string;
	language: Language;
	code: string;
	featurePath: string;
}

const featureSamples: FeatureSample[] = [
	{
		id: "workers",
		label: "Workers",
		language: "tsx",
		code: `export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/hello") {
      return Response.json({
        message: "Hello from Ploy!",
      });
    }

    return new Response("Not found", { status: 404 });
  },
};`,
		featurePath: "/features/workers",
	},
	{
		id: "static",
		label: "Static",
		language: "html",
		code: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>My Site</title>
</head>
<body>
  <h1>Hello World!</h1>
  <p>Welcome to my static site.</p>
</body>
</html>`,
		featurePath: "/features/static-sites",
	},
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
];

function WorkersUI() {
	return (
		<div className="p-4 space-y-3 min-h-[280px]">
			<div className="flex items-center gap-2 text-sm">
				<Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 font-mono text-xs">
					GET
				</Badge>
				<span className="text-zinc-600 dark:text-zinc-400 font-mono text-xs">
					/api/hello
				</span>
			</div>
			<div className="rounded-md border border-zinc-200 dark:border-zinc-700 overflow-hidden">
				<div className="bg-zinc-100 dark:bg-zinc-800 px-3 py-1.5 text-xs text-zinc-500 dark:text-zinc-400 border-b border-zinc-200 dark:border-zinc-700">
					Response
				</div>
				<div className="bg-zinc-50 dark:bg-zinc-900 p-3">
					<pre className="text-sm font-mono text-zinc-700 dark:text-zinc-300">
						{JSON.stringify({ message: "Hello from Ploy!" }, null, 2)}
					</pre>
				</div>
			</div>
			<div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
				<CheckCircle className="h-3.5 w-3.5 text-green-500" />
				<span>200 OK</span>
				<span className="text-zinc-300 dark:text-zinc-600">•</span>
				<span>12ms</span>
			</div>
		</div>
	);
}

function StaticUI() {
	return (
		<div className="p-4 min-h-[280px]">
			<div className="rounded-lg border border-zinc-200 dark:border-zinc-700 overflow-hidden shadow-sm">
				<div className="bg-zinc-100 dark:bg-zinc-800 px-3 py-2 flex items-center gap-2 border-b border-zinc-200 dark:border-zinc-700">
					<div className="flex gap-1.5">
						<div className="w-3 h-3 rounded-full bg-red-400" />
						<div className="w-3 h-3 rounded-full bg-yellow-400" />
						<div className="w-3 h-3 rounded-full bg-green-400" />
					</div>
					<div className="flex-1 flex justify-center">
						<div className="bg-white dark:bg-zinc-900 rounded px-3 py-0.5 text-xs text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
							<Globe className="h-3 w-3" />
							<span>my-site.ploy.app</span>
						</div>
					</div>
				</div>
				<div className="bg-white dark:bg-zinc-950 p-6 text-center">
					<h1 className="text-2xl font-bold text-zinc-900 dark:text-white mb-2">
						Hello World!
					</h1>
					<p className="text-zinc-600 dark:text-zinc-400">
						Welcome to my static site.
					</p>
				</div>
			</div>
		</div>
	);
}

function DbUI() {
	const rows = [
		{ id: 1, name: "Alice", email: "alice@example.com" },
		{ id: 2, name: "Bob", email: "bob@example.com" },
		{ id: 3, name: "Carol", email: "carol@example.com" },
	];

	return (
		<div className="p-4 min-h-[280px]">
			<div className="text-xs text-zinc-500 dark:text-zinc-400 mb-2 font-mono">
				SELECT * FROM users
			</div>
			<div className="rounded-md border border-zinc-200 dark:border-zinc-700 overflow-hidden">
				<table className="w-full text-sm">
					<thead className="bg-zinc-100 dark:bg-zinc-800">
						<tr>
							<th className="px-3 py-2 text-left font-medium text-zinc-600 dark:text-zinc-300">
								id
							</th>
							<th className="px-3 py-2 text-left font-medium text-zinc-600 dark:text-zinc-300">
								name
							</th>
							<th className="px-3 py-2 text-left font-medium text-zinc-600 dark:text-zinc-300">
								email
							</th>
						</tr>
					</thead>
					<tbody className="bg-white dark:bg-zinc-900">
						{rows.map((row) => (
							<tr
								key={row.id}
								className="border-t border-zinc-200 dark:border-zinc-700"
							>
								<td className="px-3 py-2 text-zinc-700 dark:text-zinc-300 font-mono">
									{row.id}
								</td>
								<td className="px-3 py-2 text-zinc-700 dark:text-zinc-300">
									{row.name}
								</td>
								<td className="px-3 py-2 text-zinc-500 dark:text-zinc-400">
									{row.email}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<div className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
				3 rows returned
			</div>
		</div>
	);
}

function QueueUI() {
	const tasks = [
		{ id: "task_1", name: "send-email", status: "completed" as const },
		{ id: "task_2", name: "process-image", status: "processing" as const },
		{ id: "task_3", name: "generate-report", status: "pending" as const },
	];

	const statusConfig = {
		completed: {
			icon: CheckCircle,
			className: "text-green-600 dark:text-green-400",
			badge:
				"bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
		},
		processing: {
			icon: Loader2,
			className: "text-blue-600 dark:text-blue-400 animate-spin",
			badge: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
		},
		pending: {
			icon: Clock,
			className: "text-zinc-400 dark:text-zinc-500",
			badge: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
		},
	};

	return (
		<div className="p-4 min-h-[280px] space-y-2">
			<div className="text-xs text-zinc-500 dark:text-zinc-400 mb-3">
				Task Queue
			</div>
			{tasks.map((task) => {
				const config = statusConfig[task.status];
				const Icon = config.icon;
				return (
					<div
						key={task.id}
						className="flex items-center justify-between p-3 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
					>
						<div className="flex items-center gap-3">
							<Icon className={cn("h-4 w-4", config.className)} />
							<span className="text-sm text-zinc-700 dark:text-zinc-300">
								{task.name}
							</span>
						</div>
						<Badge className={cn("text-xs", config.badge)}>{task.status}</Badge>
					</div>
				);
			})}
		</div>
	);
}

function WorkflowsUI() {
	const steps = [
		{ name: "welcome", status: "completed" as const, duration: "120ms" },
		{ name: "send-email", status: "completed" as const, duration: "340ms" },
		{ name: "notify-team", status: "running" as const, duration: "..." },
	];

	return (
		<div className="p-4 min-h-[280px]">
			<div className="flex items-center justify-between mb-3">
				<div className="text-xs text-zinc-500 dark:text-zinc-400">
					Workflow: onboarding
				</div>
				<Badge className="bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400 text-xs">
					Running
				</Badge>
			</div>
			<div className="space-y-0">
				{steps.map((step, index) => (
					<div key={step.name} className="flex items-start gap-3">
						<div className="flex flex-col items-center">
							{step.status === "completed" ? (
								<div className="w-6 h-6 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
									<CheckCircle className="h-4 w-4 text-green-600 dark:text-green-400" />
								</div>
							) : (
								<div className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center">
									<Loader2 className="h-4 w-4 text-blue-600 dark:text-blue-400 animate-spin" />
								</div>
							)}
							{index < steps.length - 1 && (
								<div className="w-0.5 h-8 bg-zinc-200 dark:bg-zinc-700" />
							)}
						</div>
						<div className="flex-1 pb-8">
							<div className="flex items-center justify-between">
								<span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
									{step.name}
								</span>
								<span className="text-xs text-zinc-500 dark:text-zinc-400">
									{step.duration}
								</span>
							</div>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

const uiComponents: Record<string, () => React.ReactElement> = {
	workers: WorkersUI,
	static: StaticUI,
	db: DbUI,
	queue: QueueUI,
	workflows: WorkflowsUI,
};

const AUTO_CYCLE_INTERVAL = 5000;

export function HeroCodeSamples() {
	const { resolvedTheme } = useTheme();
	const [mounted, setMounted] = useState(false);
	const [activeIndex, setActiveIndex] = useState(0);
	const [progress, setProgress] = useState(0);
	const [devMode, setDevMode] = useState(false);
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
				setActiveIndex((prev) => (prev + 1) % featureSamples.length);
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

	const activeSample = featureSamples[activeIndex];

	return (
		<div
			ref={containerRef}
			className="relative overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-800 shadow-sm bg-white dark:bg-zinc-950"
		>
			{/* Tab Headers */}
			<div className="flex border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50">
				{featureSamples.map((sample, index) => (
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

			{/* Copy Button - only in dev mode */}
			{devMode && (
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
			)}

			{/* Content with Slide Animation */}
			<div className="relative overflow-hidden">
				<div
					className="flex transition-transform duration-300 ease-in-out"
					style={{
						transform: `translateX(-${activeIndex * 100}%)`,
					}}
				>
					{featureSamples.map((sample) => (
						<div
							key={sample.id}
							className="w-full flex-shrink-0 bg-white dark:bg-zinc-950"
						>
							{devMode ? (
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
							) : (
								(() => {
									const Component = uiComponents[sample.id];
									return Component ? <Component /> : null;
								})()
							)}
						</div>
					))}
				</div>
			</div>

			{/* Footer with Learn More and Dev Mode Toggle */}
			{activeSample && (
				<div className="border-t border-zinc-200 dark:border-zinc-800 p-3 bg-zinc-50 dark:bg-zinc-900/50 flex items-center gap-3">
					<Button
						asChild
						variant="outline"
						size="sm"
						className="flex-1 text-sm"
					>
						<Link href={activeSample.featurePath}>
							Learn more
							<ArrowRight className="h-4 w-4 ml-2" />
						</Link>
					</Button>
					<Button
						type="button"
						variant={devMode ? "default" : "ghost"}
						size="sm"
						className={cn(
							"text-sm gap-1.5",
							!devMode &&
								"text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white",
						)}
						onClick={() => setDevMode(!devMode)}
					>
						<Code className="h-4 w-4" />
						<span className="hidden sm:inline">Code</span>
					</Button>
				</div>
			)}
		</div>
	);
}
