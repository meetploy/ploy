import { fetchServerData } from "@/lib/server-api";

import { EmailClient, type EmailResponse } from "./email-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function EmailPage({ params }: Props) {
	const { orgId } = await params;

	const initialEmailData = await fetchServerData<EmailResponse>(
		"GET",
		"/orgs/{orgId}/email",
		{ params: { path: { orgId } } },
	);

	return <EmailClient orgId={orgId} initialEmailData={initialEmailData} />;
}
