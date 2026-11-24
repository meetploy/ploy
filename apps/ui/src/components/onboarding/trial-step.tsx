"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Check, CreditCard, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { Step } from "@/components/ui/stepper";
import { toast } from "@/components/ui/use-toast";
import { useCheckoutReturn } from "@/hooks/useCheckoutReturn";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
import {
	CONTACT_EMAIL,
	formatTrialEnd,
	PRO_FEATURES,
	PRO_MONTHLY_PRICE,
	TRIAL_DAYS,
	trialEndFromNow,
} from "@/lib/billing";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { Alert, AlertDescription, Button, Input } from "@meetploy/storybook";

function InviteCodeForm() {
	const api = useApi();
	const queryClient = useQueryClient();
	const { capture } = useAnalytics();
	const [open, setOpen] = useState(false);
	const [code, setCode] = useState("");
	const redeem = api.useMutation("post", "/user/me/invite-code");

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		try {
			await redeem.mutateAsync({ body: { code } });
			capture("invite_code_redeemed", { location: "onboarding" });
			toast({
				title: "Invite code applied",
				description: "No card needed. Welcome to the beta!",
			});
			await queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/user/me").queryKey,
			});
		} catch {
			// The global mutation error handler shows the API's message.
		}
	};

	if (!open) {
		return (
			<p className="text-center text-sm text-muted-foreground">
				Have an invite code?{" "}
				<button
					type="button"
					className="underline underline-offset-4 hover:text-foreground"
					onClick={() => setOpen(true)}
				>
					Enter it here
				</button>
			</p>
		);
	}

	return (
		<form
			onSubmit={(event) => void submit(event)}
			className="mx-auto w-full max-w-md space-y-2"
		>
			<div className="flex gap-2">
				<Input
					aria-label="Invite code"
					placeholder="Invite code"
					value={code}
					onChange={(event) => setCode(event.target.value)}
					autoFocus
				/>
				<Button
					type="submit"
					variant="outline"
					disabled={!code.trim() || redeem.isPending}
				>
					{redeem.isPending && (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					)}
					Apply
				</Button>
			</div>
			<p className="text-center text-xs text-muted-foreground">
				Beta invite codes skip the card.{" "}
				<a
					href={`mailto:${CONTACT_EMAIL}`}
					className="underline underline-offset-4 hover:text-foreground"
				>
					Contact us
				</a>{" "}
				to get one.
			</p>
		</form>
	);
}

function SignedInAs() {
	const router = useRouter();
	const queryClient = useQueryClient();
	const { user } = useUser();
	const { signOut } = useAuth();

	if (!user) {
		return null;
	}

	return (
		<p className="text-center text-xs text-muted-foreground">
			Signed in as {user.email}.{" "}
			<button
				type="button"
				className="underline underline-offset-4 hover:text-foreground"
				onClick={() =>
					void signOut({
						fetchOptions: {
							onSuccess: () => {
								queryClient.clear();
								router.push("/login");
							},
						},
					})
				}
			>
				Sign out
			</button>
		</p>
	);
}

export function TrialStep() {
	const api = useApi();
	const { capture } = useAnalytics();
	const { selectedOrganization } = useDashboardContext();
	const organizationId = selectedOrganization?.id;

	const checkout = api.useMutation("post", "/billing/{orgId}/checkout");
	const { confirming, canceled } = useCheckoutReturn(organizationId, () => {
		capture("trial_started", { plan: "pro", location: "onboarding" });
		toast({
			title: "Your free trial has started",
			description: `You won't be charged for ${TRIAL_DAYS} days.`,
		});
	});

	const startCheckout = async () => {
		if (!organizationId) {
			return;
		}
		const returnUrl = new URL(window.location.href);
		returnUrl.searchParams.delete("session_id");
		returnUrl.searchParams.delete("checkout");
		const cancelUrl = new URL(returnUrl);
		cancelUrl.searchParams.set("checkout", "canceled");

		capture("checkout_started", {
			plan: "pro",
			billing_cycle: "monthly",
			location: "onboarding",
			trial: true,
		});

		try {
			const data = await checkout.mutateAsync({
				params: { path: { orgId: organizationId } },
				body: {
					successUrl: returnUrl.toString(),
					cancelUrl: cancelUrl.toString(),
					trial: true,
				},
			});
			window.location.href = data.url;
		} catch (error) {
			capture("checkout_failed", {
				plan: "pro",
				error_type:
					error instanceof Error ? error.message : "unknown_checkout_error",
			});
		}
	};

	return (
		<Step>
			<div className="space-y-6">
				<div className="space-y-2 text-center">
					<h1 className="text-2xl font-bold">
						Start your {TRIAL_DAYS}-day free trial
					</h1>
					<p className="text-muted-foreground">
						Add a card to activate your account. You won&apos;t be charged until{" "}
						{formatTrialEnd(trialEndFromNow())}, and you can cancel anytime
						before then.
					</p>
				</div>

				{canceled && (
					<Alert>
						<AlertDescription>
							Checkout was canceled. A valid card is required to start your
							trial.
						</AlertDescription>
					</Alert>
				)}

				<div className="rounded-lg border p-5 space-y-4">
					<div className="flex items-start justify-between gap-4">
						<div>
							<p className="text-base font-semibold">Pro</p>
							<p className="text-sm text-muted-foreground">
								Free for {TRIAL_DAYS} days, then {PRO_MONTHLY_PRICE} per month
							</p>
						</div>
						<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
							<CreditCard className="h-5 w-5 text-primary" />
						</div>
					</div>
					<ul className="space-y-2">
						{PRO_FEATURES.map((feature) => (
							<li key={feature} className="flex items-center gap-2">
								<Check className="h-4 w-4 text-primary" />
								<span className="text-sm">{feature}</span>
							</li>
						))}
					</ul>
					<Button
						className="w-full"
						onClick={() => void startCheckout()}
						disabled={!organizationId || checkout.isPending || confirming}
					>
						{(checkout.isPending || confirming) && (
							<Loader2 className="mr-2 h-4 w-4 animate-spin" />
						)}
						{confirming ? "Starting your trial..." : "Add card and start trial"}
					</Button>
				</div>

				<p className="text-center text-sm text-muted-foreground">
					Payments are processed securely by Stripe.
				</p>

				<InviteCodeForm />

				<SignedInAs />
			</div>
		</Step>
	);
}
