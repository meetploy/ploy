import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Send, Trash2 } from "lucide-react";
import { useState, type ChangeEvent } from "react";

import { EmptyState, LoadingState, PageHeader } from "@/components/shared";
import {
	clearAuthEmails,
	fetchAuthEmail,
	fetchAuthEmails,
	fetchConfig,
	sendTestEmail,
	type TestEmailInput,
} from "@/lib/api";

import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	cn,
	Input,
	Label,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Textarea,
} from "@meetploy/storybook";

/**
 * Links open in a new tab: the preview frame is sandboxed without scripts, so
 * the email can't run code or navigate the dashboard.
 */
function previewDocument(html: string): string {
	const base = '<base target="_blank">';
	return /<head[^>]*>/i.test(html)
		? html.replace(/<head[^>]*>/i, (head) => `${head}${base}`)
		: `${base}${html}`;
}

/** Delivers a test email to the worker's email() handler. */
function TestEmailCard({
	receive,
	inbox,
}: {
	receive: string[];
	inbox: boolean;
}) {
	const queryClient = useQueryClient();
	const defaultTo = receive[0]?.startsWith("*@")
		? `test${receive[0].slice(1)}`
		: (receive[0] ?? (inbox ? "inbox@in.ploy.email" : ""));
	const [form, setForm] = useState<TestEmailInput>({
		from: "sender@example.com",
		to: defaultTo,
		subject: "Hello",
		text: "This is a test email from the Ploy dev dashboard.",
	});
	const send = useMutation({
		mutationFn: sendTestEmail,
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["auth-emails"] });
		},
	});
	const update =
		(key: keyof TestEmailInput) =>
		(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
			setForm({ ...form, [key]: event.target.value });
		};
	const outcome = send.data?.result;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Send test email</CardTitle>
				<CardDescription>
					Delivers an email to your worker&apos;s email() handler, as if it
					arrived at an address in email.receive or the project&apos;s inbox
					address. Replies and forwards land in the inbox below.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<form
					className="grid gap-3 md:grid-cols-2"
					onSubmit={(event) => {
						event.preventDefault();
						send.mutate(form);
					}}
				>
					<div className="space-y-1">
						<Label htmlFor="test-email-from">From</Label>
						<Input
							id="test-email-from"
							value={form.from}
							onChange={update("from")}
						/>
					</div>
					<div className="space-y-1">
						<Label htmlFor="test-email-to">To</Label>
						<Input id="test-email-to" value={form.to} onChange={update("to")} />
					</div>
					<div className="space-y-1 md:col-span-2">
						<Label htmlFor="test-email-subject">Subject</Label>
						<Input
							id="test-email-subject"
							value={form.subject}
							onChange={update("subject")}
						/>
					</div>
					<div className="space-y-1 md:col-span-2">
						<Label htmlFor="test-email-text">Text</Label>
						<Textarea
							id="test-email-text"
							rows={3}
							value={form.text}
							onChange={update("text")}
						/>
					</div>
					<div className="flex items-center gap-3 md:col-span-2">
						<Button type="submit" size="sm" disabled={send.isPending}>
							<Send className="mr-2 h-4 w-4" />
							Send
						</Button>
						<span className="text-sm text-muted-foreground">
							{send.error
								? send.error.message
								: outcome?.rejected
									? `Rejected: ${outcome.rejected}`
									: outcome?.relayed
										? "Relayed to the original sender"
										: outcome?.success
											? "Handled by email()"
											: (outcome?.error ?? "")}
						</span>
					</div>
				</form>
			</CardContent>
		</Card>
	);
}

function EmailPreview({ id }: { id: string }) {
	const { data, isLoading } = useQuery({
		queryKey: ["auth-email", id],
		queryFn: () => fetchAuthEmail(id),
	});

	if (isLoading) {
		return <LoadingState />;
	}
	if (!data) {
		return <EmptyState>Email not found</EmptyState>;
	}
	const { email } = data;
	return (
		<div className="space-y-3">
			<div className="space-y-1 text-sm">
				{email.from && (
					<div>
						<span className="text-muted-foreground">From: </span>
						{email.from}
					</div>
				)}
				<div>
					<span className="text-muted-foreground">To: </span>
					{email.to}
				</div>
				{email.cc && (
					<div>
						<span className="text-muted-foreground">Cc: </span>
						{email.cc}
					</div>
				)}
				{email.bcc && (
					<div>
						<span className="text-muted-foreground">Bcc: </span>
						{email.bcc}
					</div>
				)}
				{email.replyTo && (
					<div>
						<span className="text-muted-foreground">Reply-To: </span>
						{email.replyTo}
					</div>
				)}
				<div>
					<span className="text-muted-foreground">Subject: </span>
					{email.subject}
				</div>
				<div className="text-muted-foreground">
					{new Date(email.createdAt).toLocaleString()}
				</div>
			</div>
			{email.html ? (
				<iframe
					title={email.subject}
					sandbox="allow-popups allow-popups-to-escape-sandbox"
					srcDoc={previewDocument(email.html)}
					className="h-[560px] w-full rounded-md border bg-white"
				/>
			) : null}
			<details className="text-sm" open={!email.html}>
				<summary className="cursor-pointer text-muted-foreground">
					Plain text
				</summary>
				<pre className="mt-2 whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs">
					{email.text}
				</pre>
			</details>
		</div>
	);
}

export function AuthEmailsPage() {
	const queryClient = useQueryClient();
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const { data, isLoading } = useQuery({
		queryKey: ["auth-emails"],
		queryFn: fetchAuthEmails,
		refetchInterval: 3000,
	});
	const { data: config } = useQuery({
		queryKey: ["config"],
		queryFn: fetchConfig,
	});
	const clear = useMutation({
		mutationFn: clearAuthEmails,
		onSuccess: async () => {
			setSelectedId(null);
			await queryClient.invalidateQueries({ queryKey: ["auth-emails"] });
		},
	});

	const emails = data?.emails ?? [];
	const selected = selectedId ?? emails[0]?.id ?? null;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title="Emails">
					<Button
						variant="outline"
						size="sm"
						disabled={emails.length === 0 || clear.isPending}
						onClick={() => {
							clear.mutate();
						}}
					>
						<Trash2 className="mr-2 h-4 w-4" />
						Clear inbox
					</Button>
				</PageHeader>
				{config?.email && (
					<TestEmailCard
						receive={config.email.receive ?? []}
						inbox={config.email.inbox ?? false}
					/>
				)}
				<div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
					<Card>
						<CardHeader>
							<CardTitle>Inbox</CardTitle>
							<CardDescription>
								Emails from Ploy Auth and from your worker&apos;s email binding.
								Under ploy dev nothing is sent; every email lands here.
							</CardDescription>
						</CardHeader>
						<CardContent>
							{isLoading ? (
								<LoadingState />
							) : emails.length === 0 ? (
								<EmptyState>
									No emails yet. Send one from your worker, sign up or request a
									password reset to see one.
								</EmptyState>
							) : (
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>Time</TableHead>
											<TableHead>Type</TableHead>
											<TableHead>To</TableHead>
											<TableHead>Subject</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{emails.map((email) => (
											<TableRow
												key={email.id}
												className={cn(
													"cursor-pointer",
													email.id === selected && "bg-muted",
												)}
												onClick={() => {
													setSelectedId(email.id);
												}}
											>
												<TableCell className="whitespace-nowrap text-xs text-muted-foreground">
													{new Date(email.createdAt).toLocaleTimeString()}
												</TableCell>
												<TableCell>
													<Badge variant="outline">
														{email.purpose === "worker" ? "Worker" : "Auth"}
													</Badge>
												</TableCell>
												<TableCell className="text-sm">{email.to}</TableCell>
												<TableCell className="text-sm">
													{email.subject}
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							)}
						</CardContent>
					</Card>
					<Card>
						<CardContent className="pt-6">
							{selected ? (
								<EmailPreview id={selected} />
							) : (
								<EmptyState>Select an email to preview it</EmptyState>
							)}
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
