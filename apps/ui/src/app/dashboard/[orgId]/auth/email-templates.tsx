"use client";

import { RotateCcw } from "lucide-react";
import { useState } from "react";

import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useApi } from "@/lib/fetch-client";

import {
	AUTH_EMAIL_KINDS,
	AUTH_EMAIL_PLACEHOLDERS,
	AUTH_EMAIL_TEMPLATE_LIMITS,
	normalizeAuthEmailTemplates,
	type AuthEmailKind,
	type AuthEmailTemplate,
	type AuthEmailTemplates,
} from "@meetploy/shared";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Textarea,
} from "@meetploy/storybook";

import type { ChangeEvent } from "react";

type TemplateField = keyof typeof AUTH_EMAIL_TEMPLATE_LIMITS;

export type TemplateDraft = Record<TemplateField, string>;
export type TemplateDrafts = Record<AuthEmailKind, TemplateDraft>;

const EMPTY_DRAFT: TemplateDraft = {
	subject: "",
	heading: "",
	body: "",
	buttonLabel: "",
};

const KINDS: Record<
	AuthEmailKind,
	{ name: string; description: string; hasButton: boolean }
> = {
	verify_email: {
		name: "Verify email",
		description: "Sent after a password sign-up to confirm the address.",
		hasButton: true,
	},
	magic_link: {
		name: "Sign-in link",
		description: "Sent when a user asks for a sign-in link.",
		hasButton: true,
	},
	email_code: {
		name: "Sign-in code",
		description:
			"Sent when a user asks for a sign-in code. With sign-in links on too, it also carries the link.",
		hasButton: true,
	},
	reset_password: {
		name: "Reset password",
		description: "Sent when a user forgets their password.",
		hasButton: true,
	},
	password_changed: {
		name: "Password changed",
		description: "Security notice after a password is changed or added.",
		hasButton: false,
	},
};

export function templateDrafts(
	templates: AuthEmailTemplates | null | undefined,
): TemplateDrafts {
	const drafts = {} as TemplateDrafts;
	for (const kind of AUTH_EMAIL_KINDS) {
		const template: AuthEmailTemplate = templates?.[kind] ?? {};
		drafts[kind] = {
			subject: template.subject ?? "",
			heading: template.heading ?? "",
			body: template.body ?? "",
			buttonLabel: template.buttonLabel ?? "",
		};
	}
	return drafts;
}

/** Stable form of the overrides, for change detection and saving. */
export function serializeTemplates(
	templates: AuthEmailTemplates | TemplateDrafts | null | undefined,
): AuthEmailTemplates | null {
	return normalizeAuthEmailTemplates(templates);
}

function isCustomized(draft: TemplateDraft): boolean {
	return Object.values(draft).some((value) => value.trim() !== "");
}

export function EmailTemplatesSettings({
	orgId,
	authBindingId,
	drafts,
	onChange,
	disabled,
}: {
	orgId: string;
	authBindingId: string;
	drafts: TemplateDrafts;
	onChange: (drafts: TemplateDrafts) => void;
	disabled: boolean;
}) {
	const api = useApi();
	const [kind, setKind] = useState<AuthEmailKind>("magic_link");
	const draft = drafts[kind];
	const info = KINDS[kind];

	// A string keeps the debounced value stable between renders.
	const request = useDebouncedValue(
		JSON.stringify({
			kind,
			template: serializeTemplates({ [kind]: draft })?.[kind] ?? null,
		}),
		300,
	);
	const preview = api.useQuery(
		"post",
		"/orgs/{id}/auth-bindings/{authBindingId}/email-preview",
		{
			params: { path: { id: orgId, authBindingId } },
			body: JSON.parse(request) as {
				kind: AuthEmailKind;
				template: AuthEmailTemplate | null;
			},
		},
		{ placeholderData: (previous) => previous },
	);

	const update = (field: TemplateField, value: string) => {
		onChange({ ...drafts, [kind]: { ...draft, [field]: value } });
	};

	const field = (
		name: TemplateField,
		label: string,
		input: "input" | "textarea" = "input",
	) => {
		const id = `email-template-${name}`;
		const props = {
			id,
			value: draft[name],
			maxLength: AUTH_EMAIL_TEMPLATE_LIMITS[name],
			placeholder: "Default",
			disabled,
			onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
				update(name, e.target.value);
			},
		};
		return (
			<div className="space-y-2">
				<div className="flex items-center justify-between">
					<Label htmlFor={id}>{label}</Label>
					<span className="text-xs text-muted-foreground">
						{draft[name].length}/{AUTH_EMAIL_TEMPLATE_LIMITS[name]}
					</span>
				</div>
				{input === "textarea" ? (
					<Textarea rows={6} {...props} />
				) : (
					<Input {...props} />
				)}
			</div>
		);
	};

	return (
		<Card>
			<CardHeader>
				<CardTitle>Email templates</CardTitle>
				<CardDescription>
					Change the wording of the auth emails. Text is sent as plain text in
					the standard layout; empty fields keep the default. The code, the link
					and the security note are always included.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-6 lg:grid-cols-2">
				<div className="space-y-4">
					<div className="space-y-2">
						<Label htmlFor="email-template-kind">Email</Label>
						<Select
							value={kind}
							onValueChange={(value) => {
								setKind(value as AuthEmailKind);
							}}
						>
							<SelectTrigger id="email-template-kind">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{AUTH_EMAIL_KINDS.map((option) => (
									<SelectItem key={option} value={option}>
										{KINDS[option].name}
										{isCustomized(drafts[option]) ? " (customized)" : ""}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<p className="text-xs text-muted-foreground">{info.description}</p>
					</div>
					{field("subject", "Subject")}
					{field("heading", "Heading")}
					{field("body", "Body", "textarea")}
					{info.hasButton && field("buttonLabel", "Button label")}
					<p className="text-xs text-muted-foreground">
						Placeholders:{" "}
						{AUTH_EMAIL_PLACEHOLDERS.map((name) => `{{${name}}}`).join(", ")}.
						Separate paragraphs with a blank line.
					</p>
					<Button
						variant="outline"
						size="sm"
						disabled={disabled || !isCustomized(draft)}
						onClick={() => {
							onChange({ ...drafts, [kind]: EMPTY_DRAFT });
						}}
					>
						<RotateCcw className="mr-2 h-4 w-4" />
						Reset to default
					</Button>
				</div>
				<div className="space-y-2">
					<Label>Preview</Label>
					<div className="rounded-md border">
						<div className="border-b px-3 py-2 text-sm">
							<span className="text-muted-foreground">Subject: </span>
							{preview.data?.subject ?? ""}
						</div>
						{preview.data ? (
							<iframe
								title="Email preview"
								sandbox=""
								srcDoc={preview.data.html}
								className="h-[520px] w-full rounded-b-md bg-white"
							/>
						) : (
							<div className="flex h-[520px] items-center justify-center text-sm text-muted-foreground">
								{preview.error ? "Preview unavailable" : "Loading preview..."}
							</div>
						)}
					</div>
				</div>
			</CardContent>
		</Card>
	);
}
