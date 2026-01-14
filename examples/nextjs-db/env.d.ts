import type { D1Database } from "@meetploy/types";

declare module "@meetploy/start/nextjs" {
	interface PloyEnv {
		DB: D1Database;
	}
}
