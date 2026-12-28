import { AgentOperations } from "@/components/landing/agent-operations";
import { BackgroundTriggers } from "@/components/landing/background-triggers";
import CallToAction from "@/components/landing/cta";
import { DeployTargets } from "@/components/landing/deploy-targets";
import { Faq } from "@/components/landing/faq";
import Features from "@/components/landing/features";
import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { PricingPlans } from "@/components/landing/pricing-plans";
import { Reliability } from "@/components/landing/reliability";
import { JsonLd } from "@/components/seo/json-ld";
import { getConfig } from "@/lib/config-server";
import { faqItems } from "@/lib/faq";
import {
	canonical,
	faqPage,
	SITE_DESCRIPTION,
	SITE_LEGAL_NAME,
	SITE_NAME,
	SITE_URL,
} from "@/lib/seo";

import type { Metadata } from "next";

export const metadata: Metadata = {
	alternates: { canonical: canonical("/") },
};

export default function Home() {
	const config = getConfig();

	const sameAs = [
		config.githubUrl,
		config.twitterUrl,
		config.discordUrl,
	].filter(Boolean);

	return (
		<>
			<JsonLd
				id="ld-organization"
				data={{
					"@context": "https://schema.org",
					"@type": "Organization",
					name: SITE_NAME,
					alternateName: ["Ploy Cloud", "meetploy", "Ploy serverless cloud"],
					legalName: SITE_LEGAL_NAME,
					url: SITE_URL,
					logo: canonical("/logo.png"),
					description: SITE_DESCRIPTION,
					sameAs,
				}}
			/>
			<JsonLd
				id="ld-software"
				data={{
					"@context": "https://schema.org",
					"@type": "SoftwareApplication",
					name: SITE_NAME,
					applicationCategory: "DeveloperApplication",
					operatingSystem: "Web",
					url: SITE_URL,
					description: SITE_DESCRIPTION,
					offers: [
						{
							"@type": "Offer",
							name: "Free",
							price: "0",
							priceCurrency: "USD",
						},
						{
							"@type": "Offer",
							name: "Pro",
							price: "10",
							priceCurrency: "USD",
							priceSpecification: {
								"@type": "UnitPriceSpecification",
								price: "10",
								priceCurrency: "USD",
								billingDuration: 1,
								billingIncrement: 1,
								unitCode: "MON",
							},
						},
					],
				}}
			/>
			<JsonLd id="ld-faq" data={faqPage(faqItems)} />

			<HeroRSC />
			<DeployTargets />
			<AgentOperations />
			<BackgroundTriggers docsUrl={config.docsUrl} />
			<Reliability />
			<Features />
			<PricingPlans />
			<Faq />
			<CallToAction />
			<Footer />
		</>
	);
}
