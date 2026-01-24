"use client";

import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { GlassContainer } from "./card";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
	"inline-flex items-center justify-center rounded-md border px-2 py-0.5 text-xs font-medium w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 gap-1 [&>svg]:pointer-events-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive transition-[color,box-shadow] overflow-hidden",
	{
		variants: {
			variant: {
				default:
					"border-transparent bg-primary text-primary-foreground [a&]:hover:bg-primary/90",
				secondary:
					"border-transparent bg-secondary text-secondary-foreground [a&]:hover:bg-secondary/90",
				destructive:
					"border-transparent bg-destructive text-white [a&]:hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
				outline:
					"text-foreground [a&]:hover:bg-accent [a&]:hover:text-accent-foreground",
			},
		},
		defaultVariants: {
			variant: "default",
		},
	},
);

function Badge({
	className,
	variant,
	asChild = false,
	...props
}: React.ComponentProps<"span"> &
	VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
	const Comp = asChild ? Slot : "span";

	return (
		<Comp
			data-slot="badge"
			className={cn(badgeVariants({ variant }), className)}
			{...props}
		/>
	);
}

interface TagProps extends React.ComponentProps<"div"> {
	icon?: React.ReactNode;
	variant?:
		| "default"
		| "success"
		| "error"
		| "warning"
		| "purple"
		| "blue"
		| "orange"
		| "emerald";
}

const tagVariantStyles = {
	default:
		"dark:text-gray-400 text-gray-600 dark:bg-gray-500/10 bg-gray-100 border-gray-200 dark:border-gray-500/20",
	success:
		"text-green-600 dark:text-green-400 dark:bg-green-500/10 bg-green-50 border-green-200 dark:border-green-500/20",
	error:
		"text-red-600 dark:text-red-400 dark:bg-red-500/10 bg-red-50 border-red-200 dark:border-red-500/20",
	warning:
		"text-yellow-600 dark:text-yellow-400 dark:bg-yellow-500/10 bg-yellow-50 border-yellow-200 dark:border-yellow-500/20",
	purple:
		"text-purple-600 dark:text-purple-400 dark:bg-purple-500/10 bg-purple-50 border-purple-200 dark:border-purple-500/20",
	blue: "text-blue-600 dark:text-blue-400 dark:bg-blue-500/10 bg-blue-50 border-blue-200 dark:border-blue-500/20",
	orange:
		"text-orange-600 dark:text-orange-400 dark:bg-orange-500/10 bg-orange-50 border-orange-200 dark:border-orange-500/20",
	emerald:
		"text-emerald-600 dark:text-emerald-400 dark:bg-emerald-500/10 bg-emerald-50 border-emerald-200 dark:border-emerald-500/20",
};

function Tag({
	className,
	icon,
	variant = "default",
	children,
	...props
}: TagProps) {
	return (
		<GlassContainer
			rounded="lg"
			shadow="sm"
			className={cn("inline-block", tagVariantStyles[variant], className)}
			{...props}
		>
			<div className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium">
				{icon && <span className="flex-shrink-0 [&>svg]:size-3">{icon}</span>}
				<span className="leading-none">{children}</span>
			</div>
		</GlassContainer>
	);
}

export { Badge, badgeVariants, Tag };
