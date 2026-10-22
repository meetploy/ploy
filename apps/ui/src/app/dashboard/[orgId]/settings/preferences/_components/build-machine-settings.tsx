"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	BUILD_MACHINE_SPECS,
	BuildMachineType,
} from "@meetploy/shared/build-enums";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Label,
	RadioGroup,
	RadioGroupItem,
} from "@meetploy/storybook";

const PLATFORM_DEFAULT = "platform";

type MachineType = `${BuildMachineType}`;

type Choice = MachineType | typeof PLATFORM_DEFAULT;

interface BuildMachineSettingsProps {
	organizationId: string;
	current: MachineType | null;
	canManage: boolean;
}

function describe(type: BuildMachineType): string {
	const spec = BUILD_MACHINE_SPECS[type];
	return `${String(spec.vcpu)} vCPU · ${String(spec.memoryGb)} GB RAM · ${String(spec.diskGb)} GB disk`;
}

export function BuildMachineSettings({
	organizationId,
	current,
	canManage,
}: BuildMachineSettingsProps) {
	const api = useApi();
	const queryClient = useQueryClient();
	const initial: Choice = current ?? PLATFORM_DEFAULT;
	const [choice, setChoice] = useState<Choice>(initial);

	const mutation = api.useMutation("patch", "/orgs/{id}", {
		onSuccess: () => {
			const queryKey = api.queryOptions("get", "/orgs").queryKey;
			void queryClient.invalidateQueries({ queryKey });
		},
	});

	const handleSave = async () => {
		try {
			await mutation.mutateAsync({
				params: { path: { id: organizationId } },
				body: {
					buildMachineType: choice === PLATFORM_DEFAULT ? null : choice,
				},
			});
			toast.success("Build machine updated. It applies to the next build.");
		} catch (error) {
			toast.error("Failed to update build machine");
			console.error("Failed to update build machine:", error);
		}
	};

	return (
		<Card>
			<CardHeader>
				<CardTitle>Build Machine</CardTitle>
				<CardDescription className="mt-1">
					The machine that builds this organization&apos;s deployments. Larger
					machines install and compile faster. Currently included in every plan.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="space-y-4">
					<RadioGroup
						value={choice}
						onValueChange={(value) => {
							setChoice(value as Choice);
						}}
						disabled={!canManage}
					>
						<div className="flex items-start space-x-2">
							<RadioGroupItem
								value={PLATFORM_DEFAULT}
								id="build-machine-platform"
							/>
							<div className="grid gap-1.5 leading-none">
								<Label
									htmlFor="build-machine-platform"
									className="font-medium cursor-pointer"
								>
									Platform default
								</Label>
								<p className="text-muted-foreground text-sm">
									Use the machine the platform is configured with.
								</p>
							</div>
						</div>
						{Object.values(BuildMachineType).map((type) => (
							<div key={type} className="flex items-start space-x-2">
								<RadioGroupItem value={type} id={`build-machine-${type}`} />
								<div className="grid gap-1.5 leading-none">
									<Label
										htmlFor={`build-machine-${type}`}
										className="font-medium cursor-pointer"
									>
										{BUILD_MACHINE_SPECS[type].label}
									</Label>
									<p className="text-muted-foreground text-sm">
										{describe(type)}
									</p>
								</div>
							</div>
						))}
					</RadioGroup>
					{canManage ? (
						<Button
							onClick={() => void handleSave()}
							disabled={mutation.isPending || choice === initial}
						>
							{mutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Save Changes
						</Button>
					) : (
						<p className="text-muted-foreground text-sm">
							Only owners and admins can change the build machine.
						</p>
					)}
				</div>
			</CardContent>
		</Card>
	);
}
