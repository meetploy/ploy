import Stripe from "stripe";

let stripeInstance: Stripe | null = null;

function getStripe(): Stripe {
	if (!stripeInstance) {
		const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
		if (!STRIPE_SECRET_KEY) {
			throw new Error("STRIPE_SECRET_KEY is not set");
		}
		stripeInstance = new Stripe(STRIPE_SECRET_KEY, {
			apiVersion: "2025-04-30.basil",
		});
	}
	return stripeInstance;
}

export const stripe = new Proxy({} as Stripe, {
	get: (_, prop) => {
		return getStripe()[prop as keyof Stripe];
	},
});
