"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

import { GlassContainer } from "./card";

interface IconContainerProps extends React.ComponentProps<"div"> {
	icon?: React.ReactNode;
	size?: "sm" | "md" | "lg";
	filled?: boolean;
}

const sizeClasses = {
	sm: "w-8 h-8",
	md: "w-10 h-10",
	lg: "w-12 h-12",
};

const iconSizeClasses = {
	sm: "[&>svg]:size-4",
	md: "[&>svg]:size-5",
	lg: "[&>svg]:size-6",
};

function IconContainer({
	icon,
	children,
	size = "md",
	className,
	...props
}: IconContainerProps) {
	return (
		<GlassContainer
			rounded="xl"
			shadow="md"
			className={cn(
				sizeClasses[size],
				iconSizeClasses[size],
				"flex items-center justify-center dark:text-gray-300 text-gray-700",
				className,
			)}
			{...props}
		>
			{icon}
			{children}
		</GlassContainer>
	);
}

export { IconContainer };
