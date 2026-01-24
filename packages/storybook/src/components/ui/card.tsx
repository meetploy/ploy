"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

// GlassContainer - base glass effect component for reuse
interface GlassContainerProps extends React.ComponentProps<"div"> {
	rounded?: "sm" | "md" | "lg" | "xl" | "2xl";
	shadow?: "sm" | "md" | "lg";
}

const roundedClasses = {
	sm: "rounded-sm",
	md: "rounded-md",
	lg: "rounded-lg",
	xl: "rounded-xl",
	"2xl": "rounded-2xl",
};

const shadowClasses = {
	sm: "dark:shadow-[0_1px_4px_rgba(0,0,0,0.3)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]",
	md: "dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] shadow-[0_1px_4px_rgba(0,0,0,0.04)]",
	lg: "dark:shadow-[0_8px_32px_rgba(0,0,0,0.4)] shadow-[0_2px_8px_rgba(0,0,0,0.04)]",
};

function GlassContainer({
	children,
	className,
	rounded = "lg",
	shadow = "md",
	...props
}: GlassContainerProps) {
	return (
		<div
			data-slot="glass-container"
			className={cn(
				"relative",
				"bg-card",
				"backdrop-blur-xl",
				"border border-border",
				roundedClasses[rounded],
				shadowClasses[shadow],
				"overflow-hidden",
				className,
			)}
			{...props}
		>
			{/* Inner diagonal gradient glow - dark theme */}
			<div
				className="absolute inset-0 pointer-events-none dark:block hidden"
				style={{
					background:
						"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
				}}
			/>
			{/* Inner diagonal gradient glow - light theme */}
			<div
				className="absolute inset-0 pointer-events-none block dark:hidden"
				style={{
					background:
						"radial-gradient(circle at top left, rgba(0, 0, 0, 0.06) 0%, transparent 50%)",
				}}
			/>
			<div className="relative z-10">{children}</div>
		</div>
	);
}

// Card - uses glass styling by default
interface CardProps extends React.ComponentProps<"div"> {
	rounded?: "sm" | "md" | "lg" | "xl" | "2xl";
	shadow?: "sm" | "md" | "lg";
}

function Card({
	className,
	rounded = "2xl",
	shadow = "lg",
	children,
	...props
}: CardProps) {
	return (
		<GlassContainer
			data-slot="card"
			rounded={rounded}
			shadow={shadow}
			className={cn("p-6", className)}
			{...props}
		>
			{children}
		</GlassContainer>
	);
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-header"
			className={cn(
				"flex flex-row items-center justify-between space-y-0 pb-2",
				className,
			)}
			{...props}
		/>
	);
}

function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<h3
			data-slot="card-title"
			className={cn(
				"font-semibold text-sm leading-none text-card-foreground",
				className,
			)}
			{...props}
		/>
	);
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<p
			data-slot="card-description"
			className={cn("text-muted-foreground text-sm", className)}
			{...props}
		/>
	);
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="card-content" className={cn(className)} {...props} />;
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-action"
			className={cn("flex-shrink-0", className)}
			{...props}
		/>
	);
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-footer"
			className={cn("flex items-center pt-4", className)}
			{...props}
		/>
	);
}

export {
	GlassContainer,
	Card,
	CardHeader,
	CardFooter,
	CardTitle,
	CardAction,
	CardDescription,
	CardContent,
};
