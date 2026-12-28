import { EnterpriseContact } from "@/components/enterprise/contact";
import { EnterpriseHero } from "@/components/enterprise/hero";
import { EnterpriseInlineCta } from "@/components/enterprise/inline-cta";
import {
	DeploymentModelsSection,
	EngagementSection,
	ProcurementSection,
	SecuritySection,
} from "@/components/enterprise/sections";
import { Faq } from "@/components/landing/faq";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { JsonLd } from "@/components/seo/json-ld";
import { enterpriseFaqItems } from "@/lib/faq";
import { canonical, SITE_NAME } from "@/lib/seo";

import type { Metadata } from "next";

const title = "Enterprise — managed, dedicated, or self-hosted serverless";
const description =
	"Run apps and AI agents on managed, dedicated, or fully self-hosted Ploy. Open source, isolated runtimes, encrypted secrets, SLAs, and 24/7 support.";

export const metadata: Metadata = {
	title: `${title} | ${SITE_NAME}`,
	description,
	alternates: { canonical: canonical("/enterprise") },
	openGraph: {
		title: "Ploy for enterprise",
		description,
		type: "website",
		url: canonical("/enterprise"),
	},
	twitter: {
		card: "summary_large_image",
		title: "Ploy for enterprise",
		description,
	},
};

export default function EnterprisePage() {
	return (
		<>
			<JsonLd
				id="ld-enterprise-breadcrumb"
				data={{
					"@context": "https://schema.org",
					"@type": "BreadcrumbList",
					itemListElement: [
						{
							"@type": "ListItem",
							position: 1,
							name: SITE_NAME,
							item: canonical("/"),
						},
						{
							"@type": "ListItem",
							position: 2,
							name: "Enterprise",
							item: canonical("/enterprise"),
						},
					],
				}}
			/>
			<JsonLd
				id="ld-enterprise-faq"
				data={{
					"@context": "https://schema.org",
					"@type": "FAQPage",
					mainEntity: enterpriseFaqItems.map((item) => ({
						"@type": "Question",
						name: item.question,
						acceptedAnswer: { "@type": "Answer", text: item.answer },
					})),
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background">
				<EnterpriseHero />
				<DeploymentModelsSection />
				<SecuritySection />
				<EnterpriseInlineCta
					title="Have a security questionnaire? Bring it."
					description="We will work through it with your team on the call, line by line."
				/>
				<EngagementSection />
				<ProcurementSection />
				<Faq
					items={enterpriseFaqItems}
					title="Enterprise questions"
					description="Deployment models, security review, pricing, and support."
				/>
				<EnterpriseContact />
			</main>
			<Footer />
		</>
	);
}
