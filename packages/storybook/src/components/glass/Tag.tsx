"use client";

import { GlassContainer } from "./GlassContainer";

import type { LucideIcon } from "lucide-react";

interface TagProps {
	icon: LucideIcon;
	label: string;
	className?: string;
}

export function Tag({ icon: Icon, label, className = "" }: TagProps) {
	return (
		<GlassContainer
			rounded="lg"
			shadow="sm"
			className={`inline-block ${className}`}
		>
			<div className="flex items-center gap-1.5 px-2.5 py-1.5">
				<Icon className="w-3 h-3 flex-shrink-0 dark:text-gray-400 text-gray-600" />
				<span className="text-xs dark:text-gray-400 text-gray-600 leading-none">
					{label}
				</span>
			</div>
		</GlassContainer>
	);
}
