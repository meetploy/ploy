import Image from "next/image";

export type LogoProps = Omit<
	React.ComponentProps<typeof Image>,
	"src" | "alt"
> & {
	className?: string;
};

const Logo = ({ className, ...props }: LogoProps) => (
	<Image
		src="/logo.png"
		alt="Ploy"
		width={32}
		height={32}
		className={className}
		{...props}
	/>
);

export default Logo;
