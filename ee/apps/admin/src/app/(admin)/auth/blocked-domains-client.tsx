"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import { normalizeBlockedEmailDomain } from "@meetploy/shared";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Textarea,
} from "@meetploy/storybook";

const numberFormatter = new Intl.NumberFormat("en-US");

/** Domains typed or pasted into the add box, split on commas and whitespace. */
function parseDomainInput(value: string): {
	domains: string[];
	errors: string[];
} {
	const domains = new Set<string>();
	const errors: string[] = [];
	for (const entry of value.split(/[\s,;]+/).filter(Boolean)) {
		const result = normalizeBlockedEmailDomain(entry);
		if (result.ok) {
			domains.add(result.domain);
		} else {
			errors.push(result.error);
		}
	}
	return { domains: Array.from(domains), errors };
}

export function BlockedDomainsClient() {
	const api = useApi();
	const [input, setInput] = useState("");
	const [search, setSearch] = useState("");
	const [editing, setEditing] = useState<string | null>(null);
	const [removing, setRemoving] = useState<string | null>(null);

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/admin/auth/blocked-email-domains",
	);

	const add = api.useMutation("post", "/admin/auth/blocked-email-domains", {
		onSuccess: async (result) => {
			toast.success(
				result.added.length === 0
					? "Those domains are already blocked"
					: `Blocked ${result.added.join(", ")}`,
			);
			setInput("");
			await refetch();
		},
	});

	const parsed = parseDomainInput(input);
	const blocked = useMemo(() => new Set(data?.domains ?? []), [data]);
	const newDomains = parsed.domains.filter((domain) => !blocked.has(domain));
	const query = search.trim().toLowerCase();
	const visible = (data?.domains ?? []).filter((domain) =>
		domain.includes(query),
	);

	return (
		<div className="flex flex-col gap-6">
			<div className="border-border bg-card flex flex-col gap-3 rounded-lg border p-4">
				<Label htmlFor="blocked-domains-input">Block domains</Label>
				<Textarea
					id="blocked-domains-input"
					placeholder="mailinator.com, guerrillamail.com"
					value={input}
					rows={2}
					autoComplete="off"
					onChange={(event) => {
						setInput(event.target.value);
					}}
				/>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<p
						className={
							parsed.errors.length > 0
								? "text-destructive text-xs"
								: "text-muted-foreground text-xs"
						}
					>
						{parsed.errors.length > 0
							? parsed.errors[0]
							: "Separate several domains with commas, spaces or new lines. They are saved in lowercase; a domain also blocks its subdomains."}
					</p>
					<Button
						disabled={
							add.isPending ||
							parsed.errors.length > 0 ||
							newDomains.length === 0
						}
						onClick={() => {
							add.mutate({ body: { domains: newDomains } });
						}}
					>
						{add.isPending
							? "Blocking…"
							: newDomains.length > 1
								? `Block ${numberFormatter.format(newDomains.length)} domains`
								: "Block domain"}
					</Button>
				</div>
			</div>

			<div className="flex flex-wrap items-center gap-3">
				<Input
					className="sm:w-72"
					placeholder="Search domains"
					value={search}
					onChange={(event) => {
						setSearch(event.target.value);
					}}
				/>
				{data ? (
					<p className="text-muted-foreground text-sm">
						{numberFormatter.format(data.domains.length)} blocked{" "}
						{data.domains.length === 1 ? "domain" : "domains"}
					</p>
				) : null}
			</div>

			{isLoading ? (
				<div className="flex flex-col gap-2">
					<Skeleton className="h-12 w-full" />
					<Skeleton className="h-12 w-full" />
					<Skeleton className="h-12 w-full" />
				</div>
			) : error || !data ? (
				<p className="text-muted-foreground text-sm">
					Could not load the blocked domains.
				</p>
			) : (
				<div className="border-border bg-card overflow-x-auto rounded-lg border">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Domain</TableHead>
								<TableHead className="text-right">Actions</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{visible.length === 0 ? (
								<TableRow>
									<TableCell
										colSpan={2}
										className="text-muted-foreground h-24 text-center"
									>
										{data.domains.length === 0
											? "No domains are blocked."
											: "No blocked domains match this search."}
									</TableCell>
								</TableRow>
							) : (
								visible.map((domain) => (
									<TableRow key={domain}>
										<TableCell className="font-mono text-sm">
											{domain}
										</TableCell>
										<TableCell>
											<div className="flex justify-end gap-2">
												<Button
													size="sm"
													variant="outline"
													onClick={() => {
														setEditing(domain);
													}}
												>
													Edit
												</Button>
												<Button
													size="sm"
													variant="destructive"
													onClick={() => {
														setRemoving(domain);
													}}
												>
													Remove
												</Button>
											</div>
										</TableCell>
									</TableRow>
								))
							)}
						</TableBody>
					</Table>
				</div>
			)}

			{editing ? (
				<EditDomainDialog
					key={editing}
					domain={editing}
					onClose={() => {
						setEditing(null);
					}}
					onDone={async () => {
						await refetch();
					}}
				/>
			) : null}
			{removing ? (
				<RemoveDomainDialog
					key={removing}
					domain={removing}
					onClose={() => {
						setRemoving(null);
					}}
					onDone={async () => {
						await refetch();
					}}
				/>
			) : null}
		</div>
	);
}

function EditDomainDialog({
	domain,
	onClose,
	onDone,
}: {
	domain: string;
	onClose: () => void;
	onDone: () => Promise<void>;
}) {
	const api = useApi();
	const [value, setValue] = useState(domain);
	const result = normalizeBlockedEmailDomain(value);
	const rename = api.useMutation(
		"patch",
		"/admin/auth/blocked-email-domains/{domain}",
		{
			onSuccess: async () => {
				toast.success(
					result.ok ? `Changed ${domain} to ${result.domain}` : "Saved",
				);
				onClose();
				await onDone();
			},
		},
	);

	return (
		<Dialog
			open={true}
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Edit blocked domain</DialogTitle>
					<DialogDescription>
						Sign-ups from {domain} are allowed again once it is replaced.
					</DialogDescription>
				</DialogHeader>
				<div className="flex flex-col gap-2">
					<Label htmlFor="blocked-domain-edit">Domain</Label>
					<Input
						id="blocked-domain-edit"
						value={value}
						autoComplete="off"
						onChange={(event) => {
							setValue(event.target.value);
						}}
					/>
					{!result.ok ? (
						<p className="text-destructive text-xs">{result.error}</p>
					) : null}
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={onClose}
						disabled={rename.isPending}
					>
						Cancel
					</Button>
					<Button
						disabled={
							rename.isPending || !result.ok || result.domain === domain
						}
						onClick={() => {
							if (!result.ok) {
								return;
							}
							rename.mutate({
								params: { path: { domain } },
								body: { domain: result.domain },
							});
						}}
					>
						{rename.isPending ? "Saving…" : "Save"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function RemoveDomainDialog({
	domain,
	onClose,
	onDone,
}: {
	domain: string;
	onClose: () => void;
	onDone: () => Promise<void>;
}) {
	const api = useApi();
	const remove = api.useMutation(
		"delete",
		"/admin/auth/blocked-email-domains/{domain}",
		{
			onSuccess: async () => {
				toast.success(`Unblocked ${domain}`);
				onClose();
				await onDone();
			},
		},
	);

	return (
		<Dialog
			open={true}
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Unblock {domain}?</DialogTitle>
					<DialogDescription>
						New users with an address on {domain} or its subdomains will be able
						to sign up on every project.
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={onClose}
						disabled={remove.isPending}
					>
						Cancel
					</Button>
					<Button
						variant="destructive"
						disabled={remove.isPending}
						onClick={() => {
							remove.mutate({ params: { path: { domain } } });
						}}
					>
						{remove.isPending ? "Removing…" : "Unblock"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
