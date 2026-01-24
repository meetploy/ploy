"use client";

import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
	"relative inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium transition-all duration-200 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-transparent dark:focus-visible:ring-white/20 focus-visible:ring-black/10 cursor-pointer overflow-hidden",
	{
		variants: {
			variant: {
				default:
					"rounded-md bg-primary text-primary-foreground shadow-xs hover:bg-primary/90",
				primary: cn(
					"rounded-lg border backdrop-blur-xl",
					"dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
					"dark:bg-white/[0.08] bg-black/[0.05]",
					"dark:border-white/[0.1] border-black/[0.1]",
					"dark:text-white text-gray-900",
					"dark:hover:bg-white/[0.15] hover:bg-black/[0.1]",
					"dark:hover:border-white/[0.2] hover:border-black/[0.2]",
				),
				secondary: cn(
					"rounded-lg border backdrop-blur-xl",
					"dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
					"dark:bg-[#1a1a1a] bg-white",
					"dark:border-white/[0.08] border-gray-200",
					"dark:text-gray-300 text-gray-700",
					"dark:hover:bg-white/[0.05] hover:bg-black/[0.04]",
					"dark:hover:text-white hover:text-gray-900",
					"dark:hover:border-white/[0.15] hover:border-gray-300",
				),
				destructive:
					"rounded-md bg-destructive text-white shadow-xs hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
				danger: cn(
					"rounded-lg border backdrop-blur-xl",
					"dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
					"dark:bg-red-500/[0.1] bg-red-500/[0.05]",
					"dark:border-red-500/[0.2] border-red-500/[0.2]",
					"dark:text-red-400 text-red-600",
					"dark:hover:bg-red-500/[0.2] hover:bg-red-500/[0.1]",
					"dark:hover:border-red-500/[0.3] hover:border-red-500/[0.3]",
				),
				success: cn(
					"rounded-lg border backdrop-blur-xl",
					"dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
					"dark:bg-emerald-500/[0.1] bg-emerald-500/[0.05]",
					"dark:border-emerald-500/[0.2] border-emerald-500/[0.2]",
					"dark:text-emerald-400 text-emerald-600",
					"dark:hover:bg-emerald-500/[0.2] hover:bg-emerald-500/[0.1]",
					"dark:hover:border-emerald-500/[0.3] hover:border-emerald-500/[0.3]",
				),
				outline:
					"rounded-md border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50",
				ghost: cn(
					"rounded-lg border border-transparent",
					"dark:text-gray-400 text-gray-600",
					"dark:hover:text-white hover:text-gray-900",
					"dark:hover:bg-white/[0.08] hover:bg-black/[0.06]",
				),
				link: "text-primary underline-offset-4 hover:underline",
				icon: cn(
					"rounded-full border backdrop-blur-xl",
					"dark:shadow-[0_1px_4px_rgba(0,0,0,0.3)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]",
					"dark:bg-white/[0.06] bg-black/[0.04]",
					"dark:border-white/[0.08] border-black/[0.08]",
					"dark:text-gray-300 text-gray-700",
					"dark:hover:bg-white/[0.12] hover:bg-black/[0.08]",
					"dark:hover:text-white hover:text-gray-900",
					"dark:hover:border-white/[0.2] hover:border-black/[0.15]",
				),
			},
			size: {
				default: "h-9 px-4 py-2 text-sm has-[>svg]:px-3",
				sm: "h-8 px-3 text-xs has-[>svg]:px-2.5",
				md: "h-10 px-4 text-sm has-[>svg]:px-3",
				lg: "h-12 px-6 text-base has-[>svg]:px-4",
				icon: "size-8 p-0 [&_svg]:size-4",
				"icon-sm": "size-8 p-0 [&_svg]:size-4",
				"icon-md": "size-10 p-0 [&_svg]:size-5",
				"icon-lg": "size-12 p-0 [&_svg]:size-6",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

// Variants that should have the glass gradient overlay
const glassVariants = [
	"primary",
	"secondary",
	"danger",
	"success",
	"icon",
] as const;

interface ButtonProps
	extends React.ComponentProps<"button">,
		VariantProps<typeof buttonVariants> {
	asChild?: boolean;
	isLoading?: boolean;
}

function Button({
	className,
	variant,
	size,
	asChild = false,
	isLoading = false,
	children,
	disabled,
	...props
}: ButtonProps) {
	const Comp = asChild ? Slot : "button";
	const hasGlassOverlay =
		variant &&
		glassVariants.includes(variant as (typeof glassVariants)[number]);

	// When asChild is true, Slot expects exactly one child element.
	// Don't wrap with additional elements in this case.
	if (asChild) {
		return (
			<Slot
				data-slot="button"
				className={cn(buttonVariants({ variant, size, className }))}
				{...props}
			>
				{children}
			</Slot>
		);
	}

	return (
		<Comp
			data-slot="button"
			className={cn(buttonVariants({ variant, size, className }))}
			disabled={disabled || isLoading}
			{...props}
		>
			{/* Gradient overlay for glass morphism effect */}
			{hasGlassOverlay && (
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
			)}

			{/* Button content */}
			<span className="relative z-10 flex items-center justify-center gap-2">
				{isLoading && <Loader2 className="size-4 animate-spin" />}
				{children}
			</span>
		</Comp>
	);
}

interface TabButtonProps extends React.ComponentProps<"button"> {
	active?: boolean;
	icon?: React.ElementType;
	"data-state"?: string;
}

const TabButton = React.forwardRef<HTMLButtonElement, TabButtonProps>(
	(
		{
			className,
			active = false,
			icon: Icon,
			children,
			"data-state": dataState,
			...props
		},
		ref,
	) => {
		const isActive = active || dataState === "active";
		return (
			<button
				ref={ref}
				data-slot="tab-button"
				data-state={dataState}
				className={cn(
					"group relative flex items-center gap-2 px-4 py-2 text-sm font-medium transition-colors duration-200 cursor-pointer",
					"dark:text-gray-400 text-gray-600 dark:hover:text-white hover:text-gray-900",
					isActive && "dark:text-white text-gray-900",
					className,
				)}
				{...props}
			>
				{Icon && <Icon className="size-4" />}
				{children}
				<span
					className={cn(
						"absolute bottom-0 left-0 right-0 h-[2px]",
						"bg-gradient-to-r from-transparent dark:via-white/60 via-black/60 to-transparent",
						"transition-transform duration-300",
						isActive ? "scale-x-100" : "scale-x-0",
					)}
				/>
			</button>
		);
	},
);
TabButton.displayName = "TabButton";

export { Button, buttonVariants, TabButton };
