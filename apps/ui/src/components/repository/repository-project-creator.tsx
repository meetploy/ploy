"use client";

import { useState } from "react";

import { ProjectKindRadio } from "@/components/repository/project-kind-radio";
import {
	RepositorySelector,
	type TemplateType,
} from "@/components/repository/repository-selector";

import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
	Separator,
} from "@meetploy/storybook";

interface Repository {
	id: number;
	name: string;
	full_name: string;
	description?: string;
	private: boolean;
	html_url: string;
	default_branch: string;
	language?: string;
	stargazers_count: number;
	forks_count: number;
	updated_at: string;
	pushed_at: string;
	connected: boolean;
}

interface RepositoryProjectCreatorProps {
	onRepositorySelect: (
		repository: Repository,
		kind: "static" | "dynamic",
	) => void;
	onRepositoryCreate?: (repository: Repository, template: TemplateType) => void;
	selectedRepositoryId?: number | null;
	maxDisplay?: number;
	isLoading?: boolean;
	hideCreateButton?: boolean;
}

export function RepositoryProjectCreator({
	onRepositorySelect,
	onRepositoryCreate = () => {},
	selectedRepositoryId,
	maxDisplay = 3,
	isLoading = false,
	hideCreateButton = false,
}: RepositoryProjectCreatorProps) {
	const [deploymentKind, setDeploymentKind] = useState<"static" | "dynamic">(
		"dynamic",
	);

	const handleRepositorySelect = (repository: Repository) => {
		onRepositorySelect(repository, deploymentKind);
	};

	return (
		<div className="space-y-4">
			<RepositorySelector
				onRepositorySelect={handleRepositorySelect}
				onRepositoryCreate={onRepositoryCreate}
				selectedRepositoryId={selectedRepositoryId}
				maxDisplay={maxDisplay}
				isLoading={isLoading}
				hideCreateButton={hideCreateButton}
			/>

			<Separator />

			<Accordion multiple={false}>
				<AccordionItem value="advanced">
					<AccordionTrigger>Advanced Options</AccordionTrigger>
					<AccordionContent>
						<ProjectKindRadio
							value={deploymentKind}
							onChange={setDeploymentKind}
						/>
					</AccordionContent>
				</AccordionItem>
			</Accordion>
		</div>
	);
}
