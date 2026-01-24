"use client";

import * as TabsPrimitive from "@radix-ui/react-tabs";
import * as React from "react";

import { cn } from "@/lib/utils";

function Tabs({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
	return (
		<TabsPrimitive.Root
			data-slot="tabs"
			className={cn("flex flex-col gap-2", className)}
			{...props}
		/>
	);
}

function TabsList({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.List>) {
	return (
		<TabsPrimitive.List
			data-slot="tabs-list"
			className={cn(
				"inline-flex items-center gap-1 border-b dark:border-white/[0.08] border-gray-200",
				className,
			)}
			{...props}
		/>
	);
}

function TabsTrigger({
	className,
	children,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
	return (
		<TabsPrimitive.Trigger
			data-slot="tabs-trigger"
			className={cn(
				"group relative flex items-center gap-2 px-4 py-2 text-sm font-medium transition-colors duration-200 cursor-pointer",
				"dark:text-gray-400 text-gray-600",
				"dark:hover:text-white hover:text-gray-900",
				"data-[state=active]:dark:text-white data-[state=active]:text-gray-900",
				"outline-none focus-visible:ring-2 focus-visible:ring-offset-2 dark:focus-visible:ring-white/20 focus-visible:ring-black/10 focus-visible:ring-offset-transparent",
				"disabled:pointer-events-none disabled:opacity-50",
				"[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
				className,
			)}
			{...props}
		>
			{children}
			{/* Underline indicator */}
			<span
				className={cn(
					"absolute bottom-0 left-0 right-0 h-[2px]",
					"bg-gradient-to-r from-transparent dark:via-white/60 via-black/60 to-transparent",
					"transition-transform duration-300",
					"scale-x-0 group-data-[state=active]:scale-x-100",
				)}
			/>
		</TabsPrimitive.Trigger>
	);
}

function TabsContent({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
	return (
		<TabsPrimitive.Content
			data-slot="tabs-content"
			className={cn("flex-1 outline-none", className)}
			{...props}
		/>
	);
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
