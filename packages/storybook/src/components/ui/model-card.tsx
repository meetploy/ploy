"use client";

import { ExternalLinkIcon, PlusIcon } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

import { Tag } from "./badge";
import { Button } from "./button";
import { Card } from "./card";
import { IconContainer } from "./icon-container";

interface Capability {
	icon: React.ReactNode;
	label: string;
}

interface ModelCardProps extends React.ComponentProps<"div"> {
	icon: React.ReactNode;
	name: string;
	provider: string;
	modelId: string;
	capabilities: Capability[];
}

function ModelCard({
	icon,
	name,
	provider,
	modelId,
	capabilities,
	className,
	...props
}: ModelCardProps) {
	return (
		<Card
			className={cn(
				"p-5",
				"dark:hover:border-white/[0.15] hover:border-gray-300",
				"transition-all duration-300",
				"group",
				className,
			)}
			{...props}
		>
			<div className="flex items-start justify-between mb-6">
				<div className="flex items-center gap-3">
					<IconContainer icon={icon} />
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
				<Button variant="icon" size="icon-sm">
					<PlusIcon />
				</Button>
			</div>

			<div className="flex flex-wrap gap-2">
				{capabilities.map((cap, index) => (
					<Tag key={index} icon={cap.icon}>
						{cap.label}
					</Tag>
				))}
			</div>
		</Card>
	);
}

export { ModelCard };
export type { ModelCardProps, Capability };
