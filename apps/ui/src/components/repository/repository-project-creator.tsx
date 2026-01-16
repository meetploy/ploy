"use client";

import { useState } from "react";

import {
	RepositorySelector,
	type TemplateType,
} from "@/components/repository/repository-selector";
import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@/lib/components/accordion";
import { Label } from "@/lib/components/label";
import { RadioGroup, RadioGroupItem } from "@/lib/components/radio-group";
import { Separator } from "@/lib/components/separator";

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

			<Accordion type="single" collapsible>
				<AccordionItem value="advanced">
					<AccordionTrigger>Advanced Options</AccordionTrigger>
					<AccordionContent>
						<div className="space-y-3">
							<Label>Project Type</Label>
							<RadioGroup
								value={deploymentKind}
								onValueChange={(value) =>
									setDeploymentKind(value as "static" | "dynamic")
								}
								className="flex flex-col space-y-2"
							>
								<div className="flex items-start space-x-3 space-y-0">
									<RadioGroupItem value="dynamic" id="dynamic" />
									<div className="space-y-1 leading-none">
										<Label htmlFor="dynamic" className="cursor-pointer">
											Dynamic Application
										</Label>
										<p className="text-sm text-muted-foreground">
											Deploy Next.js applications with full SSR support
										</p>
									</div>
								</div>
								<div className="flex items-start space-x-3 space-y-0">
									<RadioGroupItem value="static" id="static" />
									<div className="space-y-1 leading-none">
										<Label htmlFor="static" className="cursor-pointer">
											Static
										</Label>
										<p className="text-sm text-muted-foreground">
											Build static docs from .mdx files in your repository
										</p>
									</div>
								</div>
							</RadioGroup>
						</div>
					</AccordionContent>
				</AccordionItem>
			</Accordion>
		</div>
	);
}
