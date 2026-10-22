"use client";

import { Label, RadioGroup, RadioGroupItem } from "@meetploy/storybook";

export type ProjectKindChoice = "static" | "dynamic";

interface ProjectKindRadioProps {
	value: ProjectKindChoice;
	onChange: (value: ProjectKindChoice) => void;
	idPrefix?: string;
	disabled?: boolean;
}

export function ProjectKindRadio({
	value,
	onChange,
	idPrefix = "kind",
	disabled,
}: ProjectKindRadioProps) {
	return (
		<div className="space-y-3">
			<Label>Project Type</Label>
			<RadioGroup
				value={value}
				onValueChange={(next) => {
					onChange(next as ProjectKindChoice);
				}}
				className="flex flex-col space-y-2"
				disabled={disabled}
			>
				<div className="flex items-start space-x-3 space-y-0">
					<RadioGroupItem value="dynamic" id={`${idPrefix}-dynamic`} />
					<div className="space-y-1 leading-none">
						<Label htmlFor={`${idPrefix}-dynamic`} className="cursor-pointer">
							Dynamic Application
						</Label>
						<p className="text-sm text-muted-foreground">
							Deploy Next.js applications with full SSR support
						</p>
					</div>
				</div>
				<div className="flex items-start space-x-3 space-y-0">
					<RadioGroupItem value="static" id={`${idPrefix}-static`} />
					<div className="space-y-1 leading-none">
						<Label htmlFor={`${idPrefix}-static`} className="cursor-pointer">
							Static
						</Label>
						<p className="text-sm text-muted-foreground">
							Build static docs from .mdx files in your repository
						</p>
					</div>
				</div>
			</RadioGroup>
		</div>
	);
}
