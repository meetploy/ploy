import { PlainEnglish } from "@/components/legal/legal-page";

import type { ComponentProps } from "react";

const summaries: Record<string, ComponentProps<typeof PlainEnglish>> = {
	terms: {
		title: "Terms in plain English",
		intro:
			"This summary is provided for convenience and is not legally binding. The full Terms below govern your use of Ploy.",
		items: [
			{
				title: "Ploy is a cloud deployment platform",
				description:
					"We build and run your applications and provide services such as compute, storage, databases, queues, workflows, authentication, and AI connectivity.",
			},
			{
				title: "Your applications and data stay yours",
				description:
					"You retain ownership of your code, content, configuration, and customer data. You let us process it only as needed to provide and protect the service.",
			},
			{
				title: "You are responsible for what you deploy",
				description:
					"You must have the rights to your code and data, secure your applications, comply with the law, and give your own users any required notices.",
			},
			{
				title: "Third-party services may apply",
				description:
					"Features such as source control, billing, and AI rely on third parties. Their terms may also apply when you choose to use those integrations.",
			},
			{
				title: "Plans have limits",
				description:
					"Free and paid plans may include quotas and usage limits. Current prices, included usage, and billing frequency are shown before purchase.",
			},
			{
				title: "The service is provided as is",
				description:
					"Unless we sign a separate agreement with you, we do not promise uninterrupted availability or a particular service level, and our liability is limited.",
			},
		],
	},
	privacy: {
		title: "Privacy in plain English",
		intro:
			"This summary is provided for convenience and is not legally binding. The full Privacy Policy below governs.",
		items: [
			{
				title: "You control your application data",
				description:
					"Your code, configuration, secrets, databases, files, traffic, logs, and end-user data remain yours. We process them to run and protect Ploy for you.",
			},
			{
				title: "We have two privacy roles",
				description:
					"We are a controller for account, billing, website, and business data, and a processor for customer data handled on your behalf.",
			},
			{
				title: "We do not sell personal information",
				description:
					"We share data only as needed to provide the service, follow your instructions, comply with law, and protect Ploy and its users.",
			},
			{
				title: "AI data goes through LLM Gateway",
				description:
					"When you use Ploy's AI features, relevant inputs and outputs are sent to LLM Gateway and the model provider needed to complete the request.",
			},
			{
				title: "You are responsible for your end users",
				description:
					"If your application collects personal data, you decide why it is processed and must provide notices, obtain any required consent, and handle privacy requests.",
			},
			{
				title: "You can request access or deletion",
				description:
					"Contact us to exercise applicable privacy rights. Some billing, security, and backup records may remain for legal or operational reasons.",
			},
		],
	},
};

export function LegalSummary({ slug }: { slug: string }) {
	const summary = summaries[slug];

	if (!summary) {
		return null;
	}

	return <PlainEnglish {...summary} />;
}
