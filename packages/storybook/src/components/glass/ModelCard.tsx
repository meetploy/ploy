"use client";

import { PlusIcon, ExternalLinkIcon } from "lucide-react";

import { Button } from "./Button";
import { Card } from "./Card";
import { IconContainer } from "./IconContainer";
import { Tag } from "./Tag";

import type { LucideIcon } from "lucide-react";

interface Capability {
	icon: LucideIcon;
	label: string;
}

interface ModelCardProps {
	icon: LucideIcon;
	name: string;
	provider: string;
	modelId: string;
	capabilities: Capability[];
	className?: string;
}

export function ModelCard({
	icon: ModelIcon,
	name,
	provider,
	modelId,
	capabilities,
	className = "",
}: ModelCardProps) {
	return (
		<Card
			className={`
        p-5
        dark:hover:border-white/[0.15] hover:border-gray-300
        transition-all duration-300
        group
        ${className}
      `}
		>
			<div className="flex items-start justify-between mb-6">
				<div className="flex items-center gap-3">
					<IconContainer icon={ModelIcon} filled />
					<div>
						<h3 className="dark:text-white text-gray-900 font-semibold text-sm">
							{name}
						</h3>
						<div className="flex items-center gap-1.5 mt-0.5">
							<span className="dark:text-gray-500 text-gray-600 text-xs">
								{provider}
							</span>
							<span className="dark:text-gray-600 text-gray-400 text-xs">
								|
							</span>
							<a
								href="#"
								className="dark:text-gray-500 text-gray-600 dark:hover:text-gray-300 hover:text-gray-900 text-xs flex items-center gap-1 transition-colors"
							>
								{modelId}
								<ExternalLinkIcon className="w-2.5 h-2.5" />
							</a>
						</div>
					</div>
				</div>
				<Button variant="icon" icon={PlusIcon} />
			</div>

			<div className="flex flex-wrap gap-2">
				{capabilities.map((cap, index) => (
					<Tag key={index} icon={cap.icon} label={cap.label} />
				))}
			</div>
		</Card>
	);
}
