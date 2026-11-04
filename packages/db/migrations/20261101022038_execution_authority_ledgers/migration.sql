CREATE TABLE "execution_allocation" (
	"id" text PRIMARY KEY,
	"issuer_id" text NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"trusted_backend_owner_id" text NOT NULL,
	"task_owner_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"task_id" text NOT NULL,
	"logical_sandbox_id" text NOT NULL,
	"issuer_revision_at_admission" bigint NOT NULL,
	"issuer_key_revision_at_admission" bigint NOT NULL,
	"parent_content_hash" text NOT NULL,
	"parent_content_revision" bigint NOT NULL,
	"binding" jsonb NOT NULL,
	"original_execution_expires_at" timestamp NOT NULL,
	"current_attempt_id" text,
	"cas_revision" bigint NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "execution_allocation_scoped_id_unique" UNIQUE("id","organization_id","project_id"),
	CONSTRAINT "execution_allocation_logical_identity_unique" UNIQUE("organization_id","project_id","trusted_backend_owner_id","task_owner_id","tenant_id","task_id","logical_sandbox_id"),
	CONSTRAINT "execution_allocation_revisions_check" CHECK ("cas_revision" > 0 AND "cas_revision" <= 9007199254740991 AND "parent_content_revision" > 0 AND "parent_content_revision" <= 9007199254740991 AND "issuer_revision_at_admission" > 0 AND "issuer_revision_at_admission" <= 9007199254740991 AND "issuer_key_revision_at_admission" > 0 AND "issuer_key_revision_at_admission" <= 9007199254740991),
	CONSTRAINT "execution_allocation_status_check" CHECK ("status" IN ('open', 'held', 'closed')),
	CONSTRAINT "execution_allocation_binding_object_check" CHECK (jsonb_typeof("binding") = 'object')
);
--> statement-breakpoint
CREATE TABLE "execution_attempt" (
	"id" text PRIMARY KEY,
	"allocation_id" text NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"sandbox_id" text COLLATE "C" NOT NULL CONSTRAINT "execution_attempt_sandbox_unique" UNIQUE,
	"physical_sandbox_id" text NOT NULL CONSTRAINT "execution_attempt_physical_namespace_unique" UNIQUE,
	"epoch" bigint NOT NULL,
	"boot_id" text NOT NULL,
	"assigned_scope_hash" text NOT NULL,
	"request_hash" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider" text NOT NULL,
	"provider_handle" text,
	"active" boolean NOT NULL,
	"cas_revision" bigint NOT NULL,
	"status" text NOT NULL,
	"binding" jsonb NOT NULL,
	"journal" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "execution_attempt_allocation_epoch_unique" UNIQUE("allocation_id","epoch"),
	CONSTRAINT "execution_attempt_idempotency_unique" UNIQUE("allocation_id","idempotency_key"),
	CONSTRAINT "execution_attempt_boot_unique" UNIQUE("organization_id","project_id","boot_id"),
	CONSTRAINT "execution_attempt_revisions_check" CHECK ("epoch" > 0 AND "epoch" <= 9007199254740991 AND "cas_revision" > 0 AND "cas_revision" <= 9007199254740991),
	CONSTRAINT "execution_attempt_status_check" CHECK ("status" IN ('reserved', 'allocating', 'controller-ready', 'restoring', 'auth-installed', 'starting', 'ready', 'stopping', 'erasing', 'erased', 'unknown', 'failed')),
	CONSTRAINT "execution_attempt_metadata_object_check" CHECK (jsonb_typeof("binding") = 'object' AND jsonb_typeof("journal") = 'object')
);
--> statement-breakpoint
CREATE TABLE "trusted_backend_issuer" (
	"id" text PRIMARY KEY,
	"organization_id" text COLLATE "C" NOT NULL,
	"project_id" text COLLATE "C" NOT NULL,
	"trusted_backend_owner_id" text NOT NULL,
	"backend_principal_id" text NOT NULL,
	"backend_deployment_id" text NOT NULL,
	"issuer_revision" bigint NOT NULL,
	"key_revision" bigint NOT NULL,
	"public_key" text NOT NULL,
	"certified_resource_owner_scope_hash" text NOT NULL,
	"status" text NOT NULL,
	"public_metadata" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "trusted_backend_issuer_project_identity_unique" UNIQUE("organization_id","project_id","id"),
	CONSTRAINT "trusted_backend_issuer_revisions_check" CHECK ("issuer_revision" > 0 AND "issuer_revision" <= 9007199254740991 AND "key_revision" > 0 AND "key_revision" <= 9007199254740991),
	CONSTRAINT "trusted_backend_issuer_status_check" CHECK ("status" IN ('active', 'revoked')),
	CONSTRAINT "trusted_backend_issuer_metadata_object_check" CHECK (jsonb_typeof("public_metadata") = 'object')
);
--> statement-breakpoint
CREATE INDEX "execution_allocation_issuer_idx" ON "execution_allocation" ("issuer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "execution_attempt_provider_handle_unique" ON "execution_attempt" ("provider","provider_handle") WHERE "provider_handle" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_attempt_active_slot_unique" ON "execution_attempt" ("allocation_id") WHERE "active" = true;--> statement-breakpoint
CREATE INDEX "trusted_backend_issuer_deployment_idx" ON "trusted_backend_issuer" ("project_id","backend_deployment_id");--> statement-breakpoint
ALTER TABLE "execution_allocation" ADD CONSTRAINT "execution_allocation_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_allocation" ADD CONSTRAINT "execution_allocation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_allocation" ADD CONSTRAINT "execution_allocation_issuer_scope_fk" FOREIGN KEY ("issuer_id","organization_id","project_id") REFERENCES "trusted_backend_issuer"("id","organization_id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_sandbox_id_sandbox_id_fkey" FOREIGN KEY ("sandbox_id") REFERENCES "sandbox"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_allocation_scope_fk" FOREIGN KEY ("allocation_id","organization_id","project_id") REFERENCES "execution_allocation"("id","organization_id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "trusted_backend_issuer" ADD CONSTRAINT "trusted_backend_issuer_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "trusted_backend_issuer" ADD CONSTRAINT "trusted_backend_issuer_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT;