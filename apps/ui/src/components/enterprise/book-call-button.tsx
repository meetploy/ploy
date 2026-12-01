"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { useAnalytics } from "@/lib/analytics";
import { useAppConfig } from "@/lib/config";

import { Button } from "@meetploy/storybook";

import type { CtaLocation } from "@/lib/analytics";
import type { ComponentProps } from "react";

export const ENTERPRISE_HREF = "/enterprise";

type BookCallButtonProps = Omit<
	ComponentProps<typeof Button>,
	"render" | "onClick" | "children"
> & {
	location: CtaLocation;
	label?: string;
	arrow?: boolean;
	onClick?: () => void;
};

/**
 * Opens the booking link when rendered on the enterprise page, and leads to
 * the top of the enterprise page from everywhere else.
 */
export function BookCallButton({
	location,
	label = "Book a call",
	arrow = false,
	onClick,
	...props
}: BookCallButtonProps) {
	const { capture } = useAnalytics();
	const { bookCallUrl } = useAppConfig();
	const onEnterprisePage = usePathname() === ENTERPRISE_HREF;
	const href = onEnterprisePage ? bookCallUrl : ENTERPRISE_HREF;
	const external = onEnterprisePage && !bookCallUrl.startsWith("mailto:");

	const handleClick = () => {
		capture("cta_clicked", {
			cta_id: "book_a_call",
			cta_text: label,
			location,
			destination: href,
		});
		onClick?.();
	};

	return (
		<Button
			{...props}
			render={
				onEnterprisePage ? (
					<a
						href={href}
						target={external ? "_blank" : undefined}
						rel={external ? "noopener noreferrer" : undefined}
						onClick={handleClick}
					/>
				) : (
					<Link href={href} prefetch={true} onClick={handleClick} />
				)
			}
		>
			{label}
			{arrow && <ArrowRight data-icon="inline-end" />}
		</Button>
	);
}
