"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

export interface InputProps
	extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
	label?: string;
	error?: string;
	leftIcon?: React.ElementType;
	rightContent?: React.ReactNode;
	inputSize?: "sm" | "md" | "lg";
}

const sizes = {
	sm: "h-8 px-3 text-xs",
	md: "h-10 px-4 text-sm",
	lg: "h-12 px-5 text-base",
};

function Input({
	className,
	label,
	error,
	leftIcon: LeftIcon,
	rightContent,
	inputSize = "md",
	...props
}: InputProps) {
	return (
		<div className="w-full">
			{label && (
				<label className="block text-sm font-medium dark:text-white text-gray-900 mb-2">
					{label}
				</label>
			)}

			<div className="relative">
				{/* Glass morphism container */}
				<div
					className={cn(
						"relative flex items-center overflow-hidden",
						"border backdrop-blur-xl rounded-lg",
						"dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
						"dark:bg-[#1a1a1a] bg-white",
						"dark:border-white/[0.08] border-gray-200",
						"transition-all duration-200",
						"focus-within:dark:border-white/[0.15] focus-within:border-gray-300",
						error && "dark:border-red-500/[0.3] border-red-500",
						className,
					)}
				>
					{/* Gradient overlay */}
					<div className="absolute inset-0 pointer-events-none z-0">
						<div
							className="absolute inset-0 dark:opacity-0 opacity-100"
							style={{
								background:
									"radial-gradient(circle at top left, rgba(0, 0, 0, 0.06) 0%, transparent 50%)",
							}}
						/>
						<div
							className="absolute inset-0 opacity-0 dark:opacity-100"
							style={{
								background:
									"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
							}}
						/>
					</div>

					{/* Left icon */}
					{LeftIcon && (
						<div className="relative z-10 pl-4">
							<LeftIcon className="w-4 h-4 dark:text-gray-400 text-gray-600 flex-shrink-0" />
						</div>
					)}

					{/* Input field */}
					<input
						className={cn(
							"relative z-10 flex-1 bg-transparent border-0 outline-none",
							"dark:text-white text-gray-900",
							"dark:placeholder:text-gray-500 placeholder:text-gray-400",
							"disabled:opacity-50 disabled:cursor-not-allowed",
							sizes[inputSize],
							LeftIcon && "pl-2",
							rightContent !== null && "pr-2",
						)}
						{...props}
					/>

					{/* Right content */}
					{rightContent && (
						<div className="relative z-10 pr-3">{rightContent}</div>
					)}
				</div>
			</div>

			{/* Error message */}
			{error && (
				<p className="mt-2 text-xs dark:text-red-400 text-red-600">{error}</p>
			)}
		</div>
	);
}

export { Input };
