"use client";

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
	"group/button relative inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-none border border-transparent bg-clip-padding text-xs font-semibold uppercase tracking-widest transition-all outline-none select-none cursor-pointer focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
	{
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground hover:bg-primary/80",
				primary: "bg-primary text-primary-foreground hover:bg-primary/80",
				secondary:
					"bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
				outline:
					"border-border bg-transparent hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-input/30",
				ghost:
					"hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
				destructive:
					"bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
				danger:
					"bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
				success:
					"bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:bg-emerald-500/15 dark:text-emerald-400 dark:hover:bg-emerald-500/25",
				link: "text-primary underline underline-offset-4 hover:underline",
				icon: "border-border bg-transparent hover:bg-muted hover:text-foreground dark:hover:bg-input/30",
			},
			size: {
				default:
					"h-10 gap-1.5 px-6 has-data-[icon=inline-end]:pr-4 has-data-[icon=inline-start]:pl-4",
				xs: "h-7 gap-1 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3",
				sm: "h-9 gap-1 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3",
				md: "h-10 gap-1.5 px-6 has-data-[icon=inline-end]:pr-4 has-data-[icon=inline-start]:pl-4",
				lg: "h-11 gap-1.5 px-8 has-data-[icon=inline-end]:pr-5 has-data-[icon=inline-start]:pl-5",
				icon: "size-10",
				"icon-xs": "size-7 [&_svg:not([class*='size-'])]:size-3",
				"icon-sm": "size-9",
				"icon-md": "size-10",
				"icon-lg": "size-11",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

interface ButtonProps
	extends ButtonPrimitive.Props,
		VariantProps<typeof buttonVariants> {
	isLoading?: boolean;
}

function Button({
	className,
	variant = "default",
	size = "default",
	isLoading = false,
	children,
	disabled,
	render,
	nativeButton,
	...props
}: ButtonProps) {
	// Buttons are routinely rendered as links (`render={<Link />}`), which drops
	// native button semantics. Base UI needs to be told when that happens.
	const rendersNativeButton =
		nativeButton ??
		(render === undefined ||
			(React.isValidElement(render) && render.type === "button"));

	return (
		<ButtonPrimitive
			data-slot="button"
			className={cn(buttonVariants({ variant, size, className }))}
			disabled={disabled === true || isLoading}
			render={render}
			nativeButton={rendersNativeButton}
			{...props}
		>
			{isLoading && <Loader2 className="size-3.5 animate-spin" />}
			{children}
		</ButtonPrimitive>
	);
}

interface TabButtonProps extends React.ComponentProps<"button"> {
	active?: boolean;
	icon?: React.ElementType;
	"data-state"?: string;
}

const TabButton = ({
	ref,
	className,
	active = false,
	icon: Icon,
	children,
	"data-state": dataState,
	...props
}: TabButtonProps & { ref?: React.RefObject<HTMLButtonElement | null> }) => {
	const isActive = active || dataState === "active";
	return (
		<button
			ref={ref}
			data-slot="tab-button"
			data-state={dataState}
			className={cn(
				"group relative flex cursor-pointer items-center gap-2 px-4 py-2.5 text-xs font-semibold uppercase tracking-widest text-muted-foreground transition-colors duration-200 hover:text-foreground",
				isActive && "text-foreground",
				className,
			)}
			{...props}
		>
			{Icon && <Icon className="size-3.5" />}
			{children}
			<span
				className={cn(
					"absolute inset-x-0 bottom-0 h-px bg-foreground transition-transform duration-200",
					isActive ? "scale-x-100" : "scale-x-0",
				)}
			/>
		</button>
	);
};
TabButton.displayName = "TabButton";

export { Button, buttonVariants, TabButton };
export type { ButtonProps };
