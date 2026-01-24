import { OpenAPIHono } from "@hono/zod-openapi";

import { meRoutes } from "./me.js";
import { refreshRoutes } from "./refresh.js";
import { signinRoutes } from "./signin.js";
import { signoutRoutes } from "./signout.js";
import { signupRoutes } from "./signup.js";

import type { ServerTypes } from "@/vars.js";

export const authRoutes = new OpenAPIHono<ServerTypes>();

authRoutes.route("/", signupRoutes);
authRoutes.route("/", signinRoutes);
authRoutes.route("/", signoutRoutes);
authRoutes.route("/", refreshRoutes);
authRoutes.route("/", meRoutes);
