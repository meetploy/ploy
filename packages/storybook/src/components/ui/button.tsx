"use client";

import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
	"inline-flex items-center justify-center gap-2 whitespace-nowrap text-sm font-medium transition-all disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive cursor-pointer",
	{
		variants: {
			variant: {
				default:
					"rounded-md bg-primary text-primary-foreground shadow-xs hover:bg-primary/90",
				destructive:
					"rounded-md bg-destructive text-white shadow-xs hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
				outline:
					"rounded-md border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50",
				secondary:
					"rounded-md bg-secondary text-secondary-foreground shadow-xs hover:bg-secondary/80",
				ghost:
					"rounded-md hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
				link: "text-primary underline-offset-4 hover:underline",
				icon: "rounded-full dark:bg-white/[0.06] bg-black/[0.04] border dark:border-white/[0.08] border-black/[0.08] dark:text-gray-400 text-gray-600 dark:hover:text-white hover:text-gray-900 dark:hover:bg-white/[0.1] hover:bg-black/[0.08] dark:hover:border-white/[0.15] hover:border-black/[0.12]",
			},
			size: {
				default: "h-9 px-4 py-2 has-[>svg]:px-3",
				sm: "h-8 rounded-md gap-1.5 px-3 has-[>svg]:px-2.5",
				lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
				"icon-sm": "size-7 [&_svg]:size-3.5",
				"icon-md": "size-9 [&_svg]:size-4",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

function Button({
	className,
	variant,
	size,
	asChild = false,
	...props
}: React.ComponentProps<"button"> &
	VariantProps<typeof buttonVariants> & {
		asChild?: boolean;
	}) {
	const Comp = asChild ? Slot : "button";

	return (
		<Comp
			data-slot="button"
			className={cn(buttonVariants({ variant, size, className }))}
			{...props}
		/>
	);
}

interface TabButtonProps extends React.ComponentProps<"button"> {
	active?: boolean;
}

function TabButton({
	className,
	active = false,
	children,
	...props
}: TabButtonProps) {
	return (
		<button
			data-slot="tab-button"
			className={cn(
				"relative flex items-center gap-2 px-3 py-2 text-sm font-medium transition-colors duration-200 group",
				active
					? "dark:text-white text-gray-900"
					: "dark:text-gray-500 text-gray-600",
				className,
			)}
			{...props}
		>
			{children}
			<div
				className={cn(
					"absolute bottom-0 left-0 right-0 h-[1px]",
					"dark:bg-gradient-to-r dark:from-transparent dark:via-white/60 dark:to-transparent",
					"bg-gradient-to-r from-transparent via-black/40 to-transparent",
					"transition-all duration-300",
					active
						? "opacity-100 scale-x-100"
						: "opacity-0 scale-x-0 group-hover:opacity-100 group-hover:scale-x-100",
				)}
			/>
		</button>
	);
}

export { Button, buttonVariants, TabButton };
