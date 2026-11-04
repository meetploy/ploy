"use client";

import { Label, Switch } from "@meetploy/storybook";

import type { ReactNode } from "react";

export function SettingRow({
	title,
	description,
	checked,
	onCheckedChange,
	disabled,
	icon,
}: {
	title: string;
	description: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled: boolean;
	icon?: ReactNode;
}) {
	return (
		<div className="flex items-center justify-between gap-4">
			<div className="flex items-start gap-3">
				{icon}
				<div className="space-y-0.5">
					<Label>{title}</Label>
					<p className="text-sm text-muted-foreground">{description}</p>
				</div>
			</div>
			<Switch
				aria-label={title}
				checked={checked}
				onCheckedChange={onCheckedChange}
				disabled={disabled}
			/>
		</div>
	);
}
