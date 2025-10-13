import type { Variables } from "@ploy/auth";
import type { Env } from "hono/types";

export interface ServerTypes extends Env {
	Variables: Variables;
}
