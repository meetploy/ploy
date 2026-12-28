import { revalidatePricesAction } from "./actions";

export default function ActionsPage() {
	return (
		<main>
			<h1>Revalidate with a server action</h1>
			<form action={revalidatePricesAction}>
				<input name="secret" type="password" aria-label="Secret" />
				<button type="submit">Revalidate prices</button>
			</form>
		</main>
	);
}
