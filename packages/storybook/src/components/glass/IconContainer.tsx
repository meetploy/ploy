"use client";

import * as React from "react";

import { GlassContainer } from "./GlassContainer";

import type { LucideIcon } from "lucide-react";

interface IconContainerProps {
	icon?: LucideIcon;
	children?: React.ReactNode;
	size?: "sm" | "md" | "lg";
	filled?: boolean;
	className?: string;
}

const sizeClasses = {
	sm: "w-8 h-8",
	md: "w-10 h-10",
	lg: "w-12 h-12",
};

const iconSizeClasses = {
	sm: "w-4 h-4",
	md: "w-5 h-5",
	lg: "w-6 h-6",
};

export function IconContainer({
	icon: Icon,
	children,
	size = "md",
	filled = false,
	className = "",
}: IconContainerProps) {
	return (
		<GlassContainer
			rounded="xl"
			shadow="md"
			className={`
        ${sizeClasses[size]}
        flex items-center justify-center
        ${className}
      `}
		>
			{Icon && (
				<Icon
					className={`${iconSizeClasses[size]} dark:text-gray-300 text-gray-700`}
					fill={filled ? "currentColor" : "none"}
					strokeWidth={filled ? 0 : 2}
				/>
			)}
			{children}
		</GlassContainer>
	);
}
