"use client";

import { Check, Clipboard } from "lucide-react";
import { useEffect, useState } from "react";

import { GlassContainer } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export interface TimeProps {
	/** The timestamp to display (ISO string, Date object, or numeric timestamp) */
	timestamp: string | Date | number | null | undefined;
	/** Additional CSS classes */
	className?: string;
	/** Raw value to display in popover (useful for numeric timestamps) */
	rawValue?: unknown;
	/** Force the popover to be open (useful for storybook) */
	forceOpen?: boolean;
}

/**
 * Get relative time string from a date
 */
function getRelativeTime(date: Date): string {
	const now = new Date();
	const diffInSeconds = Math.floor((now.getTime() - date.getTime()) / 1000);

	if (diffInSeconds < 5) {
		return "just now";
	}
	if (diffInSeconds < 60) {
		return `${String(diffInSeconds)}s ago`;
	}
	if (diffInSeconds < 3600) {
		return `${String(Math.floor(diffInSeconds / 60))}m ago`;
	}
	if (diffInSeconds < 86400) {
		return `${String(Math.floor(diffInSeconds / 3600))}h ago`;
	}
	if (diffInSeconds < 604800) {
		return `${String(Math.floor(diffInSeconds / 86400))}d ago`;
	}
	return date.toLocaleDateString();
}

/**
 * Copy button that shows a checkmark after copying
 */
function CopyButton({ value }: { value: string }) {
	const [copied, setCopied] = useState(false);

	const handleCopy = (e: React.MouseEvent) => {
		e.stopPropagation();
		void navigator.clipboard
			.writeText(value)
			.then(() => {
				setCopied(true);
				setTimeout(() => {
					setCopied(false);
				}, 2000);
			})
			.catch(() => {
				// Fallback for older browsers
				const textarea = document.createElement("textarea");
				textarea.value = value;
				document.body.appendChild(textarea);
				textarea.select();
				try {
					document.execCommand("copy"); // eslint-disable-line @typescript-eslint/no-deprecated
				} catch {
					// ignore copy failure
				}
				document.body.removeChild(textarea);
				setCopied(true);
				setTimeout(() => {
					setCopied(false);
				}, 2000);
			});
	};

	return (
		<button
			onClick={handleCopy}
			className={cn(
				"p-1 rounded transition-colors flex-shrink-0",
				copied
					? "text-green-500"
					: "text-gray-400 hover:text-gray-600 dark:hover:text-gray-300",
			)}
			title={copied ? "Copied!" : "Copy to clipboard"}
		>
			{copied ? (
				<Check className="w-3 h-3" />
			) : (
				<Clipboard className="w-3 h-3" />
			)}
		</button>
	);
}

/**
 * A component that displays a timestamp with relative time and a hover popover
 * showing full date details (UTC ISO and local time).
 */
export function Time({
	timestamp,
	className,
	rawValue,
	forceOpen = false,
}: TimeProps) {
	const [isHovered, setIsHovered] = useState(false);
	const [, setTick] = useState(0);
	const isOpen = forceOpen || isHovered;

	// Refresh the component every second to update relative time
	useEffect(() => {
		const interval = setInterval(() => {
			setTick((t) => t + 1);
		}, 1000);

		return () => {
			clearInterval(interval);
		};
	}, []);

	if (!timestamp) {
		return null;
	}

	// Handle numeric timestamps (seconds or milliseconds)
	let dateObj: Date;
	if (typeof timestamp === "number") {
		// If timestamp is in seconds (< year 2100 in ms), convert to ms
		dateObj = new Date(timestamp < 10000000000 ? timestamp * 1000 : timestamp);
	} else {
		dateObj = new Date(timestamp);
	}

	const isoString = dateObj.toISOString();
	const localString = dateObj.toLocaleString(undefined, {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZoneName: "short",
	});
	const relativeString = getRelativeTime(dateObj);

	return (
		<div
			className={cn("relative inline-block", className)}
			onMouseEnter={() => {
				setIsHovered(true);
			}}
			onMouseLeave={() => {
				setIsHovered(false);
			}}
		>
			<time
				dateTime={isoString}
				className="cursor-help border-b border-gray-400 dark:border-gray-400 text-gray-700 dark:text-gray-300"
			>
				{relativeString}
			</time>

			{/* Popover */}
			<div
				className={cn(
					"absolute bottom-full left-1/2 -translate-x-1/2 mb-2 z-[9999] w-72",
					"transition-all duration-200 ease-out origin-bottom",
					isOpen
						? "opacity-100 scale-100 translate-y-0"
						: "opacity-0 scale-95 translate-y-2 pointer-events-none",
				)}
			>
				<GlassContainer
					rounded="lg"
					shadow="lg"
					className="p-3 text-xs !bg-white dark:!bg-gray-900 !backdrop-blur-none"
				>
					<div className="space-y-2.5">
						{rawValue !== undefined && (
							<div>
								<div className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400 font-semibold mb-0.5">
									Raw Value
								</div>
								<div className="flex items-center gap-1">
									<span className="font-mono text-gray-700 dark:text-gray-200 break-all leading-tight">
										{typeof rawValue === "object"
											? JSON.stringify(rawValue)
											: String(rawValue as string | number | boolean)}
									</span>
									<CopyButton
										value={
											typeof rawValue === "object"
												? JSON.stringify(rawValue)
												: String(rawValue as string | number | boolean)
										}
									/>
								</div>
							</div>
						)}
						<div>
							<div className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400 font-semibold mb-0.5">
								UTC ISO
							</div>
							<div className="flex items-center gap-1">
								<span className="font-mono text-gray-700 dark:text-gray-200 break-all leading-tight">
									{isoString}
								</span>
								<CopyButton value={isoString} />
							</div>
						</div>
						<div>
							<div className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400 font-semibold mb-0.5">
								Local Time
							</div>
							<div className="flex items-center gap-1">
								<span className="text-gray-700 dark:text-gray-200 leading-tight">
									{localString}
								</span>
								<CopyButton value={localString} />
							</div>
						</div>
					</div>
				</GlassContainer>
			</div>
		</div>
	);
}
