"use client";

import {
	Eye,
	EyeOff,
	KeyRound,
	Loader2,
	RefreshCw,
	Terminal,
} from "lucide-react";
import { useState } from "react";

import { CopyButton } from "@/components/ui/copy-button";
import { toast } from "@/components/ui/use-toast";
import { useApi } from "@/lib/fetch-client";
import { buildPloyDeployPrompt } from "@/lib/ploy-deploy-prompt";

import {
	buildPloyPushCommands,
	maskGitRemoteUrl,
	REMOTE_URL_TTL_PRESETS,
} from "@meetploy/shared";
import {
	Alert,
	AlertDescription,
	Button,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Time,
} from "@meetploy/storybook";

interface PushInstructionsPanelProps {
	repositoryId: string;
	defaultBranch: string;
	projectId?: string;
}

interface MintedRemote {
	remoteUrl: string;
	expiresAt: string;
}

function CommandLine({
	command,
	copyValue,
	description,
}: {
	command: string;
	copyValue: string;
	description: string;
}) {
	return (
		<div className="flex items-center gap-2 rounded-md border bg-muted/50 py-1 pl-3 pr-1 font-mono text-xs">
			<span className="select-none text-muted-foreground">$</span>
			<code className="flex-1 overflow-x-auto whitespace-nowrap py-1.5">
				{command}
			</code>
			<CopyButton value={copyValue} description={description} />
		</div>
	);
}

export function PushInstructionsPanel({
	repositoryId,
	defaultBranch,
	projectId,
}: PushInstructionsPanelProps) {
	const api = useApi();
	const [ttl, setTtl] = useState<string>(REMOTE_URL_TTL_PRESETS[0].value);
	const [minted, setMinted] = useState<MintedRemote | null>(null);
	const [revealed, setRevealed] = useState(false);
	const mint = api.useMutation(
		"post",
		"/repositories/{repositoryId}/remote-url",
	);

	const generate = async () => {
		const preset =
			REMOTE_URL_TTL_PRESETS.find((option) => option.value === ttl) ??
			REMOTE_URL_TTL_PRESETS[0];
		try {
			const result = await mint.mutateAsync({
				params: { path: { repositoryId } },
				body: { permissions: ["read", "write"], ttlSeconds: preset.seconds },
			});
			setMinted({ remoteUrl: result.remoteUrl, expiresAt: result.expiresAt });
			setRevealed(false);
		} catch (error) {
			toast({
				title: "Could not create a push URL",
				description:
					error instanceof Error ? error.message : "Please try again.",
				variant: "destructive",
			});
		}
	};

	const displayUrl = minted
		? revealed
			? minted.remoteUrl
			: maskGitRemoteUrl(minted.remoteUrl)
		: "";
	const commands = minted
		? buildPloyPushCommands(minted.remoteUrl, defaultBranch)
		: null;
	const displayCommands = minted
		? buildPloyPushCommands(displayUrl, defaultBranch)
		: null;

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-end gap-3">
				<div className="space-y-2">
					<Label>Push URL valid for</Label>
					<Select value={ttl} onValueChange={setTtl} disabled={mint.isPending}>
						<SelectTrigger className="w-[140px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{REMOTE_URL_TTL_PRESETS.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<Button
					type="button"
					variant={minted ? "outline" : "default"}
					onClick={() => void generate()}
					disabled={mint.isPending}
				>
					{mint.isPending ? (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					) : minted ? (
						<RefreshCw className="mr-2 h-4 w-4" />
					) : (
						<KeyRound className="mr-2 h-4 w-4" />
					)}
					{minted ? "Regenerate" : "Generate push URL"}
				</Button>
			</div>

			{minted && commands && displayCommands ? (
				<div className="space-y-4">
					<div className="space-y-2">
						<Label>Remote URL</Label>
						<div className="flex items-center gap-2 rounded-md border bg-muted/50 py-1 pl-3 pr-1 font-mono text-xs">
							<code
								className="flex-1 overflow-x-auto whitespace-nowrap py-1.5"
								data-testid="ploy-remote-url"
							>
								{displayUrl}
							</code>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="h-8 w-8 shrink-0"
								aria-label={revealed ? "Hide credential" : "Reveal credential"}
								onClick={() => {
									setRevealed(!revealed);
								}}
							>
								{revealed ? (
									<EyeOff className="h-4 w-4" />
								) : (
									<Eye className="h-4 w-4" />
								)}
							</Button>
							<CopyButton value={minted.remoteUrl} description="Remote URL" />
						</div>
						<div className="flex items-center gap-1 text-xs text-muted-foreground">
							Expires <Time timestamp={minted.expiresAt} />
						</div>
					</div>

					<div className="space-y-2">
						<Label>Push your code</Label>
						<CommandLine
							command={displayCommands.addRemote}
							copyValue={commands.addRemote}
							description="Add remote command"
						/>
						<CommandLine
							command={displayCommands.push}
							copyValue={commands.push}
							description="Push command"
						/>
						<p className="text-xs text-muted-foreground">
							Already added the remote? Update it with{" "}
							<code className="font-mono">git remote set-url ploy …</code>.
							Every push to <code className="font-mono">{defaultBranch}</code>{" "}
							deploys to production; other branches get preview deployments.
						</p>
					</div>

					<Alert>
						<KeyRound className="h-4 w-4" />
						<AlertDescription>
							This URL contains a credential that can push to your repository.
							Treat it like a password and regenerate it if it leaks.
						</AlertDescription>
					</Alert>
				</div>
			) : null}

			{projectId ? (
				<div className="space-y-4">
					<div className="space-y-2">
						<div className="flex items-center justify-between gap-2">
							<Label>Deploy with your AI assistant</Label>
							<CopyButton
								value={buildPloyDeployPrompt(projectId, defaultBranch)}
								description="AI deployment prompt"
							/>
						</div>
						<p className="text-sm text-muted-foreground">
							Paste this into Claude Code or your coding assistant. No GitHub
							account or push credential to share.
						</p>
						<pre
							className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-3 text-xs"
							data-testid="ploy-ai-deploy-prompt"
						>
							{buildPloyDeployPrompt(projectId, defaultBranch)}
						</pre>
					</div>
					<div className="space-y-2">
						<Label className="flex items-center gap-2">
							<Terminal className="h-4 w-4" />
							Or push with the CLI
						</Label>
						<CommandLine
							command={`npx @meetploy/cli push --project ${projectId}`}
							copyValue={`npx @meetploy/cli push --project ${projectId}`}
							description="CLI command"
						/>
						<p className="text-xs text-muted-foreground">
							The CLI mints a short-lived URL for each push and never stores it.
						</p>
					</div>
				</div>
			) : null}
		</div>
	);
}
