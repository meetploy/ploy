"use client";

import { Lock } from "lucide-react";
import { useState } from "react";

import { cn } from "@meetploy/storybook";

import { DEPLOYMENT_MODELS, PLATFORM_SERVICES } from "./deployment-models";

import type { DeploymentModelId } from "./deployment-models";

export function DeploymentBoundary() {
	const [selected, setSelected] = useState<DeploymentModelId>("self-hosted");
	const model =
		DEPLOYMENT_MODELS.find((entry) => entry.id === selected) ??
		DEPLOYMENT_MODELS[0];
	const ownInfra = model.id === "self-hosted";

	return (
		<div className="border border-border bg-background/80 backdrop-blur-sm">
			<div
				role="tablist"
				aria-label="Deployment model"
				className="grid grid-cols-3 border-b border-border"
			>
				{DEPLOYMENT_MODELS.map((entry) => (
					<button
						key={entry.id}
						type="button"
						role="tab"
						aria-selected={entry.id === selected}
						onClick={() => {
							setSelected(entry.id);
						}}
						className={cn(
							"border-r border-border px-3 py-3 text-[0.6875rem] font-semibold uppercase tracking-widest transition-colors last:border-r-0",
							entry.id === selected
								? "bg-foreground text-background"
								: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
						)}
					>
						{entry.name}
					</button>
				))}
			</div>

			<div className="p-5 sm:p-6">
				<div
					className={cn(
						"relative border border-dashed p-4 pt-7 transition-colors duration-300",
						ownInfra
							? "border-emerald-500/60 bg-emerald-500/5"
							: model.id === "dedicated"
								? "border-sky-500/60 bg-sky-500/5"
								: "border-border bg-muted/30",
					)}
				>
					<span
						className={cn(
							"absolute -top-2.5 left-3 flex items-center gap-1.5 bg-background px-2 font-mono text-[0.625rem] uppercase tracking-widest",
							ownInfra
								? "text-emerald-600 dark:text-emerald-400"
								: model.id === "dedicated"
									? "text-sky-600 dark:text-sky-400"
									: "text-muted-foreground",
						)}
					>
						<Lock className="size-3" />
						{model.boundary}
					</span>
					<ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
						{PLATFORM_SERVICES.map((service, index) => (
							<li
								key={service}
								className="flex items-center gap-2 border border-border bg-background px-2.5 py-2 text-xs"
							>
								<span className="font-mono text-[0.625rem] tabular-nums text-muted-foreground/60">
									{String(index + 1).padStart(2, "0")}
								</span>
								<span className="truncate font-medium">{service}</span>
							</li>
						))}
					</ul>
				</div>

				<dl className="mt-5 grid grid-cols-2 border-l border-t border-border text-sm">
					<div className="border-b border-r border-border p-3">
						<dt className="text-[0.625rem] font-semibold uppercase tracking-widest text-muted-foreground">
							Operated by
						</dt>
						<dd className="mt-1 font-medium">{model.operatedBy}</dd>
					</div>
					<div className="border-b border-r border-border p-3">
						<dt className="text-[0.625rem] font-semibold uppercase tracking-widest text-muted-foreground">
							Tenancy
						</dt>
						<dd className="mt-1 font-medium">{model.tenancy}</dd>
					</div>
				</dl>
				<p className="mt-4 font-mono text-xs text-muted-foreground">
					Same open-source code in every model.
				</p>
			</div>
		</div>
	);
}
