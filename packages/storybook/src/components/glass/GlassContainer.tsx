"use client";

import * as React from "react";

interface GlassContainerProps {
	children: React.ReactNode;
	className?: string;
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

export function GlassContainer({
	children,
	className = "",
	rounded = "lg",
	shadow = "md",
}: GlassContainerProps) {
	return (
		<div
			className={`
        relative
        dark:bg-[#1a1a1a] bg-white
        backdrop-blur-xl
        border
        dark:border-white/[0.08] border-gray-200
        ${roundedClasses[rounded]}
        ${shadowClasses[shadow]}
        overflow-hidden
        ${className}
      `}
		>
			{/* Inner diagonal gradient glow from top-left - dark theme */}
			<div
				className="absolute inset-0 pointer-events-none dark:block hidden"
				style={{
					background:
						"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
				}}
			/>

			{/* Inner diagonal gradient glow from top-left - light theme */}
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
