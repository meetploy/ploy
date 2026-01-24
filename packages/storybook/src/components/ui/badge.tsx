"use client";

import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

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
				tag: "bg-tag text-tag-foreground border-tag-border rounded-lg px-3 py-2 text-xs font-normal shadow-[inset_0_1px_2px_rgba(0,0,0,0.06)] dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.3)] [a&]:hover:bg-tag-active [a&]:hover:text-tag-active-foreground [a&]:hover:border-tag-active-border relative",
				"tag-active":
					"bg-tag-active text-tag-active-foreground border-tag-active-border rounded-lg px-3 py-2 text-xs font-normal border-2 shadow-[inset_0_1px_2px_rgba(0,0,0,0.04)] dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.2)] relative",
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

interface TagProps extends React.ComponentProps<"span"> {
	progress?: number;
	active?: boolean;
	icon?: React.ReactNode;
}

function Tag({
	className,
	progress,
	active = false,
	icon,
	children,
	...props
}: TagProps) {
	return (
		<span
			data-slot="tag"
			className={cn(
				"inline-flex items-center justify-between rounded-lg border px-3 py-2 text-xs font-normal relative overflow-hidden min-w-[80px]",
				active
					? "bg-tag-active text-tag-active-foreground border-tag-active-border border-2 shadow-[inset_0_1px_2px_rgba(0,0,0,0.04)] dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.2)]"
					: "bg-tag text-tag-foreground border-tag-border shadow-[inset_0_1px_2px_rgba(0,0,0,0.06)] dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.3)]",
				className,
			)}
			{...props}
		>
			{progress !== undefined && (
				<span
					className="absolute bottom-0 left-0 h-1 bg-tag-progress rounded-full"
					style={{ width: `${Math.min(100, Math.max(0, progress))}%` }}
				/>
			)}
			<span className="relative z-10">{children}</span>
			{icon && <span className="relative z-10 ml-2">{icon}</span>}
		</span>
	);
}

export { Badge, badgeVariants, Tag };
