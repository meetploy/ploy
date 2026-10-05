"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { cn } from "@/lib/utils";

const badgeVariants = cva(
	"inline-flex w-fit shrink-0 items-center justify-center gap-1.5 overflow-hidden rounded-none border px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-widest whitespace-nowrap transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 aria-invalid:border-destructive [&>svg]:pointer-events-none [&>svg]:size-3",
	{
		variants: {
			variant: {
				default:
					"border-transparent bg-primary text-primary-foreground [a&]:hover:bg-primary/80",
				secondary:
					"border-transparent bg-secondary text-secondary-foreground [a&]:hover:bg-secondary/80",
				destructive:
					"border-destructive/20 bg-destructive/10 text-destructive [a&]:hover:bg-destructive/20",
				outline:
					"border-border text-foreground [a&]:hover:bg-muted [a&]:hover:text-foreground",
			},
		},
		defaultVariants: {
			variant: "default",
		},
	},
);

function Badge({
	className,
	variant = "default",
	render,
	...props
}: useRender.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
	return useRender({
		defaultTagName: "span",
		props: mergeProps<"span">(
			{ className: cn(badgeVariants({ variant }), className) },
			props,
		),
		render,
		state: { slot: "badge", variant },
	});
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
	default: "text-muted-foreground bg-muted border-border",
	success:
		"text-emerald-700 bg-emerald-500/10 border-emerald-500/25 dark:text-emerald-400",
	error: "text-red-700 bg-red-500/10 border-red-500/25 dark:text-red-400",
	warning:
		"text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-400",
	purple:
		"text-purple-700 bg-purple-500/10 border-purple-500/25 dark:text-purple-400",
	blue: "text-blue-700 bg-blue-500/10 border-blue-500/25 dark:text-blue-400",
	orange:
		"text-orange-700 bg-orange-500/10 border-orange-500/25 dark:text-orange-400",
	emerald:
		"text-emerald-700 bg-emerald-500/10 border-emerald-500/25 dark:text-emerald-400",
};

function Tag({
	className,
	icon,
	variant = "default",
	children,
	...props
}: TagProps) {
	return (
		<div
			data-slot="tag"
			className={cn(
				"inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-widest [&_svg]:h-3 [&_svg]:w-3",
				tagVariantStyles[variant],
				className,
			)}
			{...props}
		>
			{icon && <span className="flex-shrink-0">{icon}</span>}
			<span className="leading-none">{children}</span>
		</div>
	);
}

export { Badge, badgeVariants, Tag };
