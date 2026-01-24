"use client";

import * as React from "react";

import type { LucideIcon } from "lucide-react";

interface IconButtonProps {
	variant: "icon";
	icon: LucideIcon;
	onClick?: () => void;
	className?: string;
}

interface TabButtonProps {
	variant: "tab";
	icon: LucideIcon;
	children: React.ReactNode;
	active?: boolean;
	onClick?: () => void;
	className?: string;
}

type ButtonProps = IconButtonProps | TabButtonProps;

export function Button(props: ButtonProps) {
	if (props.variant === "icon") {
		const { icon: Icon, onClick, className = "" } = props;
		return (
			<button
				onClick={onClick}
				className={`
          w-7 h-7
          flex items-center justify-center
          rounded-full
          dark:bg-white/[0.06] bg-black/[0.04]
          border dark:border-white/[0.08] border-black/[0.08]
          dark:text-gray-400 text-gray-600
          dark:hover:text-white hover:text-gray-900
          dark:hover:bg-white/[0.1] hover:bg-black/[0.08]
          dark:hover:border-white/[0.15] hover:border-black/[0.12]
          transition-all duration-200
          ${className}
        `}
			>
				<Icon className="w-3.5 h-3.5" />
			</button>
		);
	}

	const {
		icon: Icon,
		children,
		active = false,
		onClick,
		className = "",
	} = props;

	return (
		<button
			onClick={onClick}
			className={`
        relative
        flex items-center gap-2
        px-3 py-2
        text-sm font-medium
        transition-colors duration-200
        group
        ${active ? "dark:text-white text-gray-900" : "dark:text-gray-500 text-gray-600"}
        ${className}
      `}
		>
			<Icon className="w-4 h-4 relative z-10" />
			<span className="relative z-10">{children}</span>

			{/* Animated bottom border on hover */}
			<div
				className={`
          absolute bottom-0 left-0 right-0 h-[1px]
          dark:bg-gradient-to-r dark:from-transparent dark:via-white/60 dark:to-transparent
          bg-gradient-to-r from-transparent via-black/40 to-transparent
          transition-all duration-300
          ${active ? "opacity-100 scale-x-100" : "opacity-0 scale-x-0 group-hover:opacity-100 group-hover:scale-x-100"}
        `}
			/>
		</button>
	);
}
