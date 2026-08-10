"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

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
	sm: "shadow-none",
	md: "shadow-xs",
	lg: "shadow-sm",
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
				"relative bg-card text-card-foreground ring-1 ring-border",
				roundedClasses[rounded],
				shadowClasses[shadow],
				className,
			)}
			{...props}
		>
			{children}
		</div>
	);
}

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
				"font-heading text-sm font-semibold uppercase leading-none tracking-wider text-card-foreground",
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
			className={cn("text-sm leading-relaxed text-muted-foreground", className)}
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
