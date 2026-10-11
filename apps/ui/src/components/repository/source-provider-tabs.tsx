"use client";

import { GitBranch, Github } from "lucide-react";

import { useAppConfig } from "@/lib/config";

import { Tabs, TabsList, TabsTrigger } from "@meetploy/storybook";

import type { SourceProviderChoice } from "@/lib/source-provider";

interface SourceProviderTabsProps {
	value: SourceProviderChoice;
	onChange: (value: SourceProviderChoice) => void;
	disabled?: boolean;
}

/** GitHub / Ploy Git switch; hidden when Ploy Git is not enabled. */
export function SourceProviderTabs({
	value,
	onChange,
	disabled,
}: SourceProviderTabsProps) {
	const config = useAppConfig();
	if (!config.codeStorageEnabled) {
		return null;
	}

	return (
		<Tabs
			value={value}
			onValueChange={(next) => {
				onChange(next as SourceProviderChoice);
			}}
		>
			<TabsList className="w-full">
				<TabsTrigger value="github" disabled={disabled}>
					<Github />
					GitHub
				</TabsTrigger>
				<TabsTrigger value="ploy" disabled={disabled}>
					<GitBranch />
					Ploy Git
				</TabsTrigger>
			</TabsList>
		</Tabs>
	);
}
