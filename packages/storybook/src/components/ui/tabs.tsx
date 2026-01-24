"use client";

import * as TabsPrimitive from "@radix-ui/react-tabs";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { TabButton } from "./button";
import { cn } from "@/lib/utils";

type TabsVariant = "underline" | "pill";

const TabsContext = React.createContext<TabsVariant>("underline");

const tabsListVariants = cva("flex", {
	variants: {
		variant: {
			underline: "border-b border-border",
			pill: "bg-muted text-muted-foreground inline-flex h-9 w-fit items-center justify-center rounded-lg p-[3px]",
		},
	},
	defaultVariants: {
		variant: "underline",
	},
});

const tabsTriggerPillStyles = cn(
	"cursor-pointer data-[state=active]:bg-background dark:data-[state=active]:text-foreground",
	"focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:outline-ring",
	"dark:data-[state=active]:border-input dark:data-[state=active]:bg-input/30",
	"text-foreground dark:text-muted-foreground",
	"inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5",
	"whitespace-nowrap rounded-md border border-transparent px-2 py-1 text-sm font-medium",
	"transition-[color,box-shadow] focus-visible:outline-1 focus-visible:ring-[3px]",
	"disabled:pointer-events-none disabled:opacity-50 data-[state=active]:shadow-sm",
	"[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
);

interface TabsProps
	extends React.ComponentProps<typeof TabsPrimitive.Root>,
		VariantProps<typeof tabsListVariants> {}

function Tabs({ className, variant = "underline", ...props }: TabsProps) {
	return (
		<TabsContext.Provider value={variant ?? "underline"}>
			<TabsPrimitive.Root
				data-slot="tabs"
				className={cn("flex flex-col gap-2", className)}
				{...props}
			/>
		</TabsContext.Provider>
	);
}

function TabsList({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.List>) {
	const variant = React.useContext(TabsContext);
	return (
		<TabsPrimitive.List
			data-slot="tabs-list"
			className={cn(tabsListVariants({ variant }), className)}
			{...props}
		/>
	);
}

function TabsTrigger({
	className,
	children,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
	const variant = React.useContext(TabsContext);

	if (variant === "pill") {
		return (
			<TabsPrimitive.Trigger
				data-slot="tabs-trigger"
				className={cn(tabsTriggerPillStyles, className)}
				{...props}
			>
				{children}
			</TabsPrimitive.Trigger>
		);
	}

	return (
		<TabsPrimitive.Trigger asChild {...props}>
			<TabButton className={className}>{children}</TabButton>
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
export type { TabsVariant };
