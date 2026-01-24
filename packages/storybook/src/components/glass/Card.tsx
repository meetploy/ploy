"use client";

import * as React from "react";

import { GlassContainer } from "./GlassContainer";

interface CardProps {
	children: React.ReactNode;
	className?: string;
}

export function Card({ children, className = "" }: CardProps) {
	return (
		<GlassContainer rounded="2xl" shadow="lg" className={`p-6 ${className}`}>
			{children}
		</GlassContainer>
	);
}

interface CardHeaderProps {
	children: React.ReactNode;
	className?: string;
}

export function CardHeader({ children, className = "" }: CardHeaderProps) {
	return (
		<div
			className={`flex flex-row items-center justify-between space-y-0 pb-2 ${className}`}
		>
			{children}
		</div>
	);
}

interface CardTitleProps {
	children: React.ReactNode;
	className?: string;
}

export function CardTitle({ children, className = "" }: CardTitleProps) {
	return (
		<h3
			className={`dark:text-white text-gray-900 font-semibold text-sm ${className}`}
		>
			{children}
		</h3>
	);
}

interface CardDescriptionProps {
	children: React.ReactNode;
	className?: string;
}

export function CardDescription({
	children,
	className = "",
}: CardDescriptionProps) {
	return (
		<p className={`dark:text-gray-400 text-gray-500 text-sm ${className}`}>
			{children}
		</p>
	);
}

interface CardContentProps {
	children: React.ReactNode;
	className?: string;
}

export function CardContent({ children, className = "" }: CardContentProps) {
	return <div className={`${className}`}>{children}</div>;
}

interface CardFooterProps {
	children: React.ReactNode;
	className?: string;
}

export function CardFooter({ children, className = "" }: CardFooterProps) {
	return (
		<div className={`flex items-center pt-4 ${className}`}>{children}</div>
	);
}
