import CallToAction from "@/components/landing/cta";
import { Faq } from "@/components/landing/faq";
import Features from "@/components/landing/features";
import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { PricingPlans } from "@/components/landing/pricing-plans";
import { JsonLd } from "@/components/seo/json-ld";
import { getConfig } from "@/lib/config-server";
import { faqItems } from "@/lib/faq";
import { canonical, SITE_DESCRIPTION, SITE_NAME, SITE_URL } from "@/lib/seo";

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
			<JsonLd
				id="ld-faq"
				data={{
					"@context": "https://schema.org",
					"@type": "FAQPage",
					mainEntity: faqItems.map((item) => ({
						"@type": "Question",
						name: item.question,
						acceptedAnswer: { "@type": "Answer", text: item.answer },
					})),
				}}
			/>

			<HeroRSC />
			<Features />
			<PricingPlans />
			<Faq />
			<CallToAction />
			<Footer />
		</>
	);
}
