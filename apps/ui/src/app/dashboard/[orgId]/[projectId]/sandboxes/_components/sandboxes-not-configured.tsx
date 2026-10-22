"use client";

import { Boxes } from "lucide-react";

import { ResourceEmptyState } from "@/components/shared/resource-empty-state";

export function SandboxesNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Sandboxes</h2>
				</div>
				<ResourceEmptyState
					icon={Boxes}
					resourceName="Sandboxes"
					title="No Sandboxes Yet"
					description="This project hasn't launched any sandboxes. Add a sandbox binding to ploy.yaml, then call env.<binding>.get(id) from your worker to launch one."
					configExample={{
						code: ["sandbox:", "  SANDBOX: default"].join("\n"),
						bindingExamples: ["SANDBOX"],
					}}
				/>
			</div>
		</div>
	);
}
