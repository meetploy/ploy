import { LegalCard, LegalPage } from "@/components/legal/legal-page";
import { canonical } from "@/lib/seo";

const documents = [
	{
		href: "/legal/terms",
		title: "Terms of Use",
		description:
			"The agreement governing access to Ploy, including accounts, billing, deployed applications, acceptable use, and third-party services.",
		linkLabel: "Read the terms",
	},
	{
		href: "/legal/privacy",
		title: "Privacy Policy",
		description:
			"How we collect, use, share, retain, and protect personal information and customer data across the Ploy platform.",
		linkLabel: "Read the privacy policy",
	},
	{
		href: "/legal/sub-processors",
		title: "Sub-processors",
		description:
			"The third parties that process personal data to help us operate Ploy, including what they do and the data they receive.",
		linkLabel: "Review sub-processors",
	},
];

export default function LegalPageOverview() {
	return (
		<LegalPage
			title="Legal information"
			description="The documents that govern Ploy and explain how data is handled when you use our hosted deployment platform."
		>
			<div className="grid gap-5 sm:grid-cols-2">
				{documents.map((document) => (
					<LegalCard key={document.href} {...document} />
				))}
			</div>
		</LegalPage>
	);
}

export function generateMetadata() {
	const description =
		"Review Ploy's Terms of Use, Privacy Policy, and sub-processor disclosures.";

	return {
		title: "Legal information | Ploy",
		description,
		alternates: { canonical: canonical("/legal") },
		// A link hub with no content of its own; the documents are indexed.
		robots: { index: false, follow: true },
		openGraph: {
			title: "Legal information | Ploy",
			description,
			type: "website",
		},
	};
}
