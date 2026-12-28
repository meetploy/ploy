export const TRIAL_DAYS = 7;

export const PRO_MONTHLY_PRICE = "$10";

export const CONTACT_EMAIL = "contact@meetploy.com";

export const PRO_FEATURES = [
	"Custom domains",
	"Unlimited deployments",
	"Priority support",
	"Advanced analytics",
	"Team collaboration",
];

export function formatTrialEnd(date: Date | string): string {
	return new Date(date).toLocaleDateString(undefined, {
		month: "long",
		day: "numeric",
		year: "numeric",
	});
}

export function trialEndFromNow(): Date {
	return new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
}
