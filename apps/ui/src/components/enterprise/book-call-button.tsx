"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { useAnalytics } from "@/lib/analytics";

import { Button } from "@meetploy/storybook";

import type { CtaLocation } from "@/lib/analytics";
import type { ComponentProps } from "react";

export const ENTERPRISE_CONTACT_HREF = "/enterprise#contact";

type BookCallButtonProps = Omit<
	ComponentProps<typeof Button>,
	"render" | "onClick" | "children"
> & {
	location: CtaLocation;
	label?: string;
	arrow?: boolean;
	onClick?: () => void;
};

export function BookCallButton({
	location,
	label = "Book a call",
	arrow = false,
	onClick,
	...props
}: BookCallButtonProps) {
	const { capture } = useAnalytics();

	return (
		<Button
			{...props}
			render={
				<Link
					href={ENTERPRISE_CONTACT_HREF}
					prefetch={true}
					onClick={() => {
						capture("cta_clicked", {
							cta_id: "book_a_call",
							cta_text: label,
							location,
							destination: ENTERPRISE_CONTACT_HREF,
						});
						onClick?.();
					}}
				/>
			}
		>
			{label}
			{arrow && <ArrowRight data-icon="inline-end" />}
		</Button>
	);
}
