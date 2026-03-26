import { cn } from "@/lib/cn";

interface ThemedImageProps {
	alt: string;
	lightSrc: string;
	darkSrc: string;
	caption?: string;
	className?: string;
}

export function ThemedImage({
	alt,
	lightSrc,
	darkSrc,
	caption,
	className,
}: ThemedImageProps) {
	return (
		<figure className={cn("my-6", className)}>
			<img
				src={lightSrc}
				alt={alt}
				loading="lazy"
				className="block dark:hidden w-full rounded-xl border border-fd-border shadow-sm"
			/>
			<img
				src={darkSrc}
				alt={alt}
				loading="lazy"
				className="hidden dark:block w-full rounded-xl border border-fd-border shadow-sm"
			/>
			{caption ? (
				<figcaption className="mt-2 text-sm text-fd-muted-foreground">
					{caption}
				</figcaption>
			) : null}
		</figure>
	);
}
