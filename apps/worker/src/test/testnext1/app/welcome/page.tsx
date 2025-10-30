export default function Welcome() {
	const date = new Date();
	date.setFullYear(date.getFullYear() + 1);
	console.log("app log; client date:", date.toISOString());
	return <div>sup! {date.toISOString()} new with log!</div>;
}
