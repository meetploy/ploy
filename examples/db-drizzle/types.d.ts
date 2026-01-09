// Declare text module types for migration files
declare module "*.sql" {
	const content: string;
	export default content;
}
