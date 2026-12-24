CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"signed_in_at" timestamp,
	"reads_audit" boolean DEFAULT false NOT NULL,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"created_at" timestamp NOT NULL,
	"metadata" text,
	CONSTRAINT "organization_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"active_organization_id" text,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "two_factor" (
	"id" text PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" text NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"two_factor_enabled" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "access_link" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"hash" text NOT NULL,
	"created_by" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"membership_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_link_hash_unique" UNIQUE("hash")
);
--> statement-breakpoint
CREATE TABLE "agent" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"coding_tool" text NOT NULL,
	"connection_id" text,
	"model" text,
	"helpers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"runtime_mode" text NOT NULL,
	"max_minutes" integer DEFAULT 120 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_versions" (
	"organization_id" text NOT NULL,
	"tool" text NOT NULL,
	"mode" text DEFAULT 'automatic' NOT NULL,
	"version" text,
	"taken" text,
	"stable" text,
	"newest" text,
	"releases" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"stopped" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checked_at" timestamp with time zone,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"problem" text,
	CONSTRAINT "agent_versions_organization_id_tool_pk" PRIMARY KEY("organization_id","tool")
);
--> statement-breakpoint
CREATE TABLE "api_token" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"hash" text NOT NULL,
	"user_id" text,
	"scopes" jsonb NOT NULL,
	"project_ids" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "api_token_hash_unique" UNIQUE("hash")
);
--> statement-breakpoint
CREATE TABLE "attempt" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"generation" integer NOT NULL,
	"machine_id" text NOT NULL,
	"state" text DEFAULT 'assigned' NOT NULL,
	"reason" text NOT NULL,
	"agents" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"plans" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lease_hash" text NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"clock_stopped_at" timestamp with time zone,
	"stopping" boolean DEFAULT false NOT NULL,
	"trouble" jsonb,
	"accepted_seq" integer DEFAULT 0 NOT NULL,
	"input_cursor" integer NOT NULL,
	"prompted" integer NOT NULL,
	"input_acked" integer NOT NULL,
	"publication" text,
	"start_sha" text,
	"head_sha" text,
	"cause" text,
	"error" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_entry" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_entry_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" text NOT NULL,
	"actor" jsonb NOT NULL,
	"action" text NOT NULL,
	"target" jsonb NOT NULL,
	"outcome" text DEFAULT 'done' NOT NULL,
	"data" jsonb NOT NULL,
	"names" jsonb,
	"names_digest" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_seal" (
	"organization_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"entry_id" bigint NOT NULL,
	"hash" text NOT NULL,
	CONSTRAINT "audit_seal_organization_id_seq_pk" PRIMARY KEY("organization_id","seq"),
	CONSTRAINT "audit_seal_entry_id_unique" UNIQUE("entry_id")
);
--> statement-breakpoint
CREATE TABLE "audit_webhook" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"secret_id" text NOT NULL,
	"url" text NOT NULL,
	"delivered_seq" bigint NOT NULL,
	"delivered_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"problem" text,
	"failing_since" timestamp with time zone,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_limit" (
	"key" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "breaker" (
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"cause" text NOT NULL,
	"text" text NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"failures" integer NOT NULL,
	"until" timestamp with time zone,
	"probe_job_id" text,
	"probe_until" timestamp with time zone,
	CONSTRAINT "breaker_organization_id_kind_key_pk" PRIMARY KEY("organization_id","kind","key")
);
--> statement-breakpoint
CREATE TABLE "budget" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text,
	"period" text NOT NULL,
	"limit_micro_usd" bigint,
	"limit_tokens" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "change" (
	"job_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"state" text DEFAULT 'none' NOT NULL,
	"branch" text NOT NULL,
	"head_sha" text,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"number" integer,
	"url" text,
	"merged_at" timestamp with time zone,
	"merged_sha" text,
	"published_head_sha" text,
	"pull" jsonb,
	"base_sha" text,
	"merge_issue" text,
	"review_job_id" text,
	"queued_head_sha" text,
	"merge_requested_by" jsonb,
	"problem" text,
	"observed_at" timestamp with time zone,
	"host_lease" text,
	"host_lease_until" timestamp with time zone,
	"merge_intent" text,
	"repairs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connection" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"secret_id" text,
	"runner_owner" text,
	"runner_until" timestamp with time zone,
	"webhook_secret_id" text,
	"problem" text,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "enrollment_token" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"pool_id" text NOT NULL,
	"hash" text NOT NULL,
	"created_by" text,
	"service_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "enrollment_token_hash_unique" UNIQUE("hash")
);
--> statement-breakpoint
CREATE TABLE "evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"sequence" bigint GENERATED ALWAYS AS IDENTITY (sequence name "evidence_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"tolerated" boolean DEFAULT false NOT NULL,
	"feedback_id" text,
	"account_id" text,
	"retired" boolean DEFAULT false NOT NULL,
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"head_sha" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"conclusion" text NOT NULL,
	"url" text,
	"detail" text,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "federated_identity" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"issuer" text,
	"subject" text,
	"external_id" text,
	"managed_role" boolean DEFAULT false NOT NULL,
	"blocked" boolean DEFAULT false NOT NULL,
	CONSTRAINT "federated_identity_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "gateway_key" (
	"hash" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"models" jsonb NOT NULL,
	"hosts_limited" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"named" boolean DEFAULT true NOT NULL,
	"task" text NOT NULL,
	"interactive" boolean DEFAULT false NOT NULL,
	"run_next" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"wait" jsonb,
	"parked_at" timestamp with time zone,
	"stopped" boolean DEFAULT false NOT NULL,
	"cause" text,
	"authority" text DEFAULT 'shift' NOT NULL,
	"read_only" boolean DEFAULT false NOT NULL,
	"source_kind" text NOT NULL,
	"source_key" text,
	"source_hash" text,
	"source_url" text,
	"source_label" text,
	"requested_by" text,
	"requester" jsonb,
	"run_by" text,
	"requested_by_token" text,
	"agent_id" text NOT NULL,
	"base_branch" text NOT NULL,
	"base_sha" text,
	"branch" text NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"next_reason" text DEFAULT 'start' NOT NULL,
	"handoff" text,
	"recoveries" integer DEFAULT 0 NOT NULL,
	"follow_ups" integer DEFAULT 0 NOT NULL,
	"checkpoint_ref" text,
	"checkpoint_sha" text,
	"not_before" timestamp with time zone,
	"dismissed_generation" integer,
	"details_removed_at" timestamp with time zone,
	"state_since" timestamp with time zone DEFAULT now() NOT NULL,
	"last_event_seq" integer DEFAULT 0 NOT NULL,
	"last_input_seq" integer DEFAULT 0 NOT NULL,
	"summary" text,
	"error" text,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cost_micro_usd" bigint DEFAULT 0,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_change" (
	"job_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"base" text NOT NULL,
	"head" text NOT NULL,
	"files" jsonb NOT NULL,
	"truncated" boolean NOT NULL,
	"patch" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_event" (
	"job_id" text NOT NULL,
	"seq" integer NOT NULL,
	"organization_id" text NOT NULL,
	"generation" integer NOT NULL,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "job_event_job_id_seq_pk" PRIMARY KEY("job_id","seq")
);
--> statement-breakpoint
CREATE TABLE "job_file" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"name" text NOT NULL,
	"size" integer NOT NULL,
	"digest" text,
	"content" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_input" (
	"job_id" text NOT NULL,
	"seq" integer NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"data" jsonb NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_input_job_id_seq_pk" PRIMARY KEY("job_id","seq")
);
--> statement-breakpoint
CREATE TABLE "job_request" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"generation" integer NOT NULL,
	"external_id" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"detail" text,
	"action" jsonb,
	"options" jsonb NOT NULL,
	"multiple" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"answer" jsonb,
	"answered_by" text,
	"answered_name" text,
	"answered_at" timestamp with time zone,
	"carried" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_session" (
	"job_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"input_seq" integer NOT NULL,
	"archive" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_work" (
	"job_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"base" text NOT NULL,
	"head" text NOT NULL,
	"bundle" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lictory_session" (
	"organization_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"session_id" text NOT NULL,
	"grant" text NOT NULL,
	"job_id" text,
	"lease_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"git_id" text,
	"git_expires_at" timestamp with time zone,
	"event_base" integer DEFAULT 0 NOT NULL,
	"acked" integer DEFAULT 0 NOT NULL,
	"input_cursor" integer NOT NULL,
	"used_before" jsonb DEFAULT '{"inputTokens":0,"outputTokens":0,"costMicroUsd":0}'::jsonb NOT NULL,
	"stuck_since" timestamp with time zone,
	"returned" jsonb,
	CONSTRAINT "lictory_session_connection_id_session_id_pk" PRIMARY KEY("connection_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "machine_outage" (
	"organization_id" text NOT NULL,
	"machine_id" text NOT NULL,
	"from" timestamp with time zone NOT NULL,
	"to" timestamp with time zone,
	CONSTRAINT "machine_outage_machine_id_from_pk" PRIMARY KEY("machine_id","from")
);
--> statement-breakpoint
CREATE TABLE "machine_sign_in" (
	"organization_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"machine_id" text NOT NULL,
	"serial" text NOT NULL,
	"state" text NOT NULL,
	"account" text,
	"until" timestamp with time zone,
	"problem" text,
	"checked_at" timestamp with time zone,
	"leaving" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_sign_in_connection_id_machine_id_pk" PRIMARY KEY("connection_id","machine_id")
);
--> statement-breakpoint
CREATE TABLE "message_receipt" (
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"key" text NOT NULL,
	"digest" text NOT NULL,
	CONSTRAINT "message_receipt_job_id_key_pk" PRIMARY KEY("job_id","key")
);
--> statement-breakpoint
CREATE TABLE "model_call" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"tokens" bigint NOT NULL,
	"micro_usd" bigint NOT NULL,
	"estimate" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"credential_kind" text NOT NULL,
	"owner_user_id" text,
	"wires" jsonb NOT NULL,
	"base_url" text,
	"secret_id" text,
	"coding_tool" text,
	"models" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"problem" text,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "machine" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"pool_id" text NOT NULL,
	"name" text NOT NULL,
	"reach" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"credential_hash" text NOT NULL,
	"machine" jsonb NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"refusing" boolean DEFAULT false NOT NULL,
	"last_error" jsonb,
	"agents" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_credential_hash_unique" UNIQUE("credential_hash")
);
--> statement-breakpoint
CREATE TABLE "notification" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"project_id" text,
	"method" text NOT NULL,
	"fingerprint" text NOT NULL,
	"secret_id" text NOT NULL,
	"preferences" jsonb NOT NULL,
	"seen" jsonb DEFAULT '{"keys":[],"open":{}}'::jsonb NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"report_day" text,
	"delivered_at" timestamp with time zone,
	"problem" text,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_fingerprint_unique" UNIQUE("fingerprint")
);
--> statement-breakpoint
CREATE TABLE "organization_setting" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"settings" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "pool" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"project_ids" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"key" text NOT NULL,
	"visibility" text NOT NULL,
	"connection_id" text,
	"repository" text NOT NULL,
	"clone_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"default_agent_id" text,
	"instructions" text DEFAULT '' NOT NULL,
	"setup_command" text,
	"environment" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"policy" jsonb NOT NULL,
	"policy_version" integer DEFAULT 1 NOT NULL,
	"policy_changed_by" text,
	"lictory_connection_id" text,
	"next_job_number" integer DEFAULT 1 NOT NULL,
	"issue_poll" text,
	"pipelines" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"paused_at" timestamp with time zone,
	"stopped" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_member" (
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"managed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_member_project_id_user_id_pk" PRIMARY KEY("project_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "project_secret" (
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"scope" text NOT NULL,
	"secret_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_secret_project_id_name_pk" PRIMARY KEY("project_id","name")
);
--> statement-breakpoint
CREATE TABLE "schedule" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"title" text NOT NULL,
	"task" text NOT NULL,
	"agent_id" text,
	"cron" text NOT NULL,
	"time_zone" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"owner_user_id" text NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_job_id" text,
	"problem" text,
	"skipped" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secret" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"purpose" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "setup_complete" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sign_in_provider" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"settings" jsonb NOT NULL,
	"secret_id" text NOT NULL,
	"revision" text NOT NULL,
	"test" jsonb,
	"scim_token_hash" text,
	CONSTRAINT "sign_in_provider_scim_token_hash_unique" UNIQUE("scim_token_hash")
);
--> statement-breakpoint
CREATE TABLE "trigger" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"template" text NOT NULL,
	"agent_id" text NOT NULL,
	"secret_hash" text NOT NULL,
	"secret_by" text,
	"enabled" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_record" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"job_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"model" text,
	"source" text NOT NULL,
	"input_tokens" bigint NOT NULL,
	"cached_input_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cost_micro_usd" bigint,
	"unpriced_micro_usd" bigint DEFAULT 0 NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_total" (
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"day" date NOT NULL,
	"agent_id" text NOT NULL,
	"requested_by" text,
	"model" text,
	"input_tokens" bigint NOT NULL,
	"cached_input_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cost_micro_usd" bigint NOT NULL,
	"calls" integer NOT NULL,
	"unpriced" integer NOT NULL,
	"estimated" integer NOT NULL,
	"unpriced_micro_usd" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_delivery" (
	"organization_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"delivery_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_delivery_connection_id_delivery_id_pk" PRIMARY KEY("connection_id","delivery_id")
);
--> statement-breakpoint
CREATE TABLE "worker_pass" (
	"id" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_link" ADD CONSTRAINT "access_link_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_link" ADD CONSTRAINT "access_link_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_connection_id_model_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."model_connection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt" ADD CONSTRAINT "attempt_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt" ADD CONSTRAINT "attempt_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt" ADD CONSTRAINT "attempt_machine_id_machine_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machine"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_webhook" ADD CONSTRAINT "audit_webhook_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_webhook" ADD CONSTRAINT "audit_webhook_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "breaker" ADD CONSTRAINT "breaker_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget" ADD CONSTRAINT "budget_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget" ADD CONSTRAINT "budget_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change" ADD CONSTRAINT "change_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change" ADD CONSTRAINT "change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change" ADD CONSTRAINT "change_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_webhook_secret_id_secret_id_fk" FOREIGN KEY ("webhook_secret_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollment_token" ADD CONSTRAINT "enrollment_token_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollment_token" ADD CONSTRAINT "enrollment_token_pool_id_pool_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."pool"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollment_token" ADD CONSTRAINT "enrollment_token_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollment_token" ADD CONSTRAINT "enrollment_token_service_id_api_token_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."api_token"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "federated_identity" ADD CONSTRAINT "federated_identity_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "federated_identity" ADD CONSTRAINT "federated_identity_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_key" ADD CONSTRAINT "gateway_key_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_key" ADD CONSTRAINT "gateway_key_attempt_id_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."attempt"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_key" ADD CONSTRAINT "gateway_key_connection_id_model_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."model_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_run_by_user_id_fk" FOREIGN KEY ("run_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_requested_by_token_api_token_id_fk" FOREIGN KEY ("requested_by_token") REFERENCES "public"."api_token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_agent_id_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_change" ADD CONSTRAINT "job_change_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_change" ADD CONSTRAINT "job_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_event" ADD CONSTRAINT "job_event_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_event" ADD CONSTRAINT "job_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_file" ADD CONSTRAINT "job_file_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_file" ADD CONSTRAINT "job_file_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_input" ADD CONSTRAINT "job_input_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_input" ADD CONSTRAINT "job_input_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_input" ADD CONSTRAINT "job_input_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_answered_by_user_id_fk" FOREIGN KEY ("answered_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_session" ADD CONSTRAINT "job_session_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_session" ADD CONSTRAINT "job_session_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work" ADD CONSTRAINT "job_work_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_work" ADD CONSTRAINT "job_work_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lictory_session" ADD CONSTRAINT "lictory_session_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lictory_session" ADD CONSTRAINT "lictory_session_connection_id_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lictory_session" ADD CONSTRAINT "lictory_session_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lictory_session" ADD CONSTRAINT "lictory_session_lease_id_secret_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lictory_session" ADD CONSTRAINT "lictory_session_git_id_secret_id_fk" FOREIGN KEY ("git_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_outage" ADD CONSTRAINT "machine_outage_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_outage" ADD CONSTRAINT "machine_outage_machine_id_machine_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machine"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_sign_in" ADD CONSTRAINT "machine_sign_in_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_sign_in" ADD CONSTRAINT "machine_sign_in_connection_id_model_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."model_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_sign_in" ADD CONSTRAINT "machine_sign_in_machine_id_machine_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machine"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_receipt" ADD CONSTRAINT "message_receipt_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_receipt" ADD CONSTRAINT "message_receipt_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_call" ADD CONSTRAINT "model_call_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_connection" ADD CONSTRAINT "model_connection_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_connection" ADD CONSTRAINT "model_connection_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_connection" ADD CONSTRAINT "model_connection_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine" ADD CONSTRAINT "machine_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine" ADD CONSTRAINT "machine_pool_id_pool_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."pool"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_setting" ADD CONSTRAINT "organization_setting_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pool" ADD CONSTRAINT "pool_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_connection_id_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_default_agent_id_agent_id_fk" FOREIGN KEY ("default_agent_id") REFERENCES "public"."agent"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_policy_changed_by_user_id_fk" FOREIGN KEY ("policy_changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_lictory_connection_id_connection_id_fk" FOREIGN KEY ("lictory_connection_id") REFERENCES "public"."connection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_secret" ADD CONSTRAINT "project_secret_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_secret" ADD CONSTRAINT "project_secret_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_secret" ADD CONSTRAINT "project_secret_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_agent_id_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret" ADD CONSTRAINT "secret_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_in_provider" ADD CONSTRAINT "sign_in_provider_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_in_provider" ADD CONSTRAINT "sign_in_provider_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger" ADD CONSTRAINT "trigger_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger" ADD CONSTRAINT "trigger_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger" ADD CONSTRAINT "trigger_agent_id_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger" ADD CONSTRAINT "trigger_secret_by_user_id_fk" FOREIGN KEY ("secret_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_record" ADD CONSTRAINT "usage_record_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_total" ADD CONSTRAINT "usage_total_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_connection_id_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "member_organizationId_idx" ON "member" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "member_userId_idx" ON "member" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "twoFactor_userId_idx" ON "two_factor" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "access_link_org" ON "access_link" USING btree ("organization_id","email");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_name" ON "agent" USING btree ("organization_id","name") WHERE "agent"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "agent_versions_due" ON "agent_versions" USING btree ("next_check_at");--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_generation" ON "attempt" USING btree ("job_id","generation");--> statement-breakpoint
CREATE INDEX "attempt_ended" ON "attempt" USING btree ("organization_id","ended_at");--> statement-breakpoint
CREATE INDEX "attempt_kept" ON "attempt" USING btree ("organization_id","job_id") WHERE "attempt"."publication"='kept';--> statement-breakpoint
CREATE UNIQUE INDEX "attempt_live" ON "attempt" USING btree ("job_id") WHERE "attempt"."state" in ('assigned','running','waiting');--> statement-breakpoint
CREATE INDEX "attempt_machine_live" ON "attempt" USING btree ("machine_id") WHERE "attempt"."state" in ('assigned','running','waiting');--> statement-breakpoint
CREATE INDEX "attempt_machine_ended" ON "attempt" USING btree ("machine_id","ended_at");--> statement-breakpoint
CREATE INDEX "audit_org" ON "audit_entry" USING btree ("organization_id","id");--> statement-breakpoint
CREATE INDEX "audit_target" ON "audit_entry" USING btree ("organization_id",("target"->>'id'));--> statement-breakpoint
CREATE INDEX "auth_limit_expiry" ON "auth_limit" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "budget_org" ON "budget" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "change_open" ON "change" USING btree ("organization_id","job_id") WHERE "change"."state" = 'open';--> statement-breakpoint
CREATE INDEX "change_problem" ON "change" USING btree ("organization_id","job_id") WHERE "change"."problem" is not null;--> statement-breakpoint
CREATE INDEX "change_pr" ON "change" USING btree ("organization_id","number") WHERE "change"."number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "change_number" ON "change" USING btree ("project_id","number") WHERE "change"."number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_name" ON "connection" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "evidence_head" ON "evidence" USING btree ("job_id","head_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "federated_subject" ON "federated_identity" USING btree ("organization_id","issuer","subject");--> statement-breakpoint
CREATE INDEX "gateway_attempt" ON "gateway_key" USING btree ("attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_number" ON "job" USING btree ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "job_source" ON "job" USING btree ("project_id","source_kind","source_key") WHERE "job"."source_key" is not null;--> statement-breakpoint
CREATE INDEX "job_queue" ON "job" USING btree ("organization_id","created_at") WHERE "job"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "job_created" ON "job" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "job_project_created" ON "job" USING btree ("organization_id","project_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "job_live" ON "job" USING btree ("organization_id","project_id") WHERE "job"."state" in ('assigned','running','waiting');--> statement-breakpoint
CREATE INDEX "job_pending" ON "job" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "job"."state" in ('queued','held','waiting');--> statement-breakpoint
CREATE INDEX "job_attention" ON "job" USING btree ("organization_id","requested_by") WHERE "job"."state" in ('failed','waiting');--> statement-breakpoint
CREATE INDEX "job_recent" ON "job" USING btree ("organization_id","updated_at");--> statement-breakpoint
CREATE INDEX "job_file_job" ON "job_file" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_request_external" ON "job_request" USING btree ("job_id","generation","external_id");--> statement-breakpoint
CREATE INDEX "job_request_open" ON "job_request" USING btree ("organization_id") WHERE "job_request"."state" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "lictory_job" ON "lictory_session" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "machine_outage_open" ON "machine_outage" USING btree ("machine_id") WHERE "machine_outage"."to" is null;--> statement-breakpoint
CREATE INDEX "machine_sign_in_machine" ON "machine_sign_in" USING btree ("organization_id","machine_id");--> statement-breakpoint
CREATE INDEX "model_call_org" ON "model_call" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "model_connection_name" ON "model_connection" USING btree ("organization_id","name") WHERE "model_connection"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "machine_org" ON "machine" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "notification_org" ON "notification" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "notification_due" ON "notification" USING btree ("run_at");--> statement-breakpoint
CREATE INDEX "outbox_due" ON "outbox" USING btree ("run_at") WHERE "outbox"."state" in ('queued','running');--> statement-breakpoint
CREATE UNIQUE INDEX "pool_name" ON "pool" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "pool_default" ON "pool" USING btree ("organization_id") WHERE "pool"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "project_key" ON "project" USING btree ("organization_id","key");--> statement-breakpoint
CREATE INDEX "schedule_due" ON "schedule" USING btree ("next_run_at") WHERE "schedule"."enabled";--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_name" ON "trigger" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "usage_org_at" ON "usage_record" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "usage_job" ON "usage_record" USING btree ("job_id");
--> statement-breakpoint
CREATE FUNCTION refuse_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The one change allowed: names go when a person who left asks for it.
    IF to_jsonb(NEW) = to_jsonb(OLD) || '{"names": null}' THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'The audit log is append-only.';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_entry_append_only BEFORE UPDATE OR DELETE ON "audit_entry" FOR EACH ROW EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE TRIGGER audit_entry_keep BEFORE TRUNCATE ON "audit_entry" FOR EACH STATEMENT EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE TRIGGER audit_seal_append_only BEFORE UPDATE OR DELETE ON "audit_seal" FOR EACH ROW EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE TRIGGER audit_seal_keep BEFORE TRUNCATE ON "audit_seal" FOR EACH STATEMENT EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE FUNCTION audit_names_digest(names jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(names::text, 'UTF8')), 'hex')
$$;
--> statement-breakpoint
CREATE FUNCTION salt_audit_names() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Salted, so nobody can guess an erased name from its digest.
  NEW.names := coalesce(NEW.names, '{}') || jsonb_build_object('salt', gen_random_uuid());
  NEW.names_digest := audit_names_digest(NEW.names);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_entry_names BEFORE INSERT ON "audit_entry" FOR EACH ROW EXECUTE FUNCTION salt_audit_names();
--> statement-breakpoint
CREATE FUNCTION audit_hash(e audit_entry, previous text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(previous || jsonb_build_object(
    'id', e.id, 'organization', e.organization_id, 'actor', e.actor, 'action', e.action, 'target', e.target,
    'outcome', e.outcome, 'data', e.data, 'names', e.names_digest, 'at', extract(epoch FROM e.created_at)
  )::text, 'UTF8')), 'hex')
$$;
--> statement-breakpoint
CREATE FUNCTION seal_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  last audit_seal;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('audit'), hashtext(NEW.organization_id));
  SELECT * INTO last FROM audit_seal WHERE organization_id = NEW.organization_id ORDER BY seq DESC LIMIT 1;
  INSERT INTO audit_seal (organization_id, seq, entry_id, hash)
    VALUES (NEW.organization_id, coalesce(last.seq, 0) + 1, NEW.id, audit_hash(NEW, coalesce(last.hash, '')));
  RETURN NULL;
END $$;
--> statement-breakpoint
-- At commit, so the chain has the order of commits and nothing waits for its lock while it holds a job.
CREATE CONSTRAINT TRIGGER audit_entry_seal AFTER INSERT ON "audit_entry" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION seal_audit();
--> statement-breakpoint
CREATE FUNCTION search_words(value text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT to_tsvector('simple', regexp_replace(value, '[^[:alnum:]]+', ' ', 'g'))
$$;
--> statement-breakpoint
CREATE INDEX job_words ON job USING gin(search_words(title || ' ' || task || ' ' || branch));
--> statement-breakpoint
CREATE INDEX change_words ON change USING gin(search_words(files::text));
--> statement-breakpoint
-- Checkpoints can be the only copy of a change. Never index the patch text.
CREATE FUNCTION changed_paths(files jsonb) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT public.search_words((jsonb_path_query_array(files, '$[*].path') || jsonb_path_query_array(files, '$[*].previousPath'))::text)
$$;
--> statement-breakpoint
CREATE INDEX job_change_words ON job_change USING gin(changed_paths(files));
--> statement-breakpoint
CREATE FUNCTION mark_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF TG_TABLE_NAME = 'job' THEN NEW.state_since := now();
    ELSIF NEW.state = 'merged' THEN NEW.merged_at := now();
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER mark_job BEFORE UPDATE OF state ON job FOR EACH ROW EXECUTE FUNCTION mark_transition();
--> statement-breakpoint
CREATE TRIGGER mark_merge BEFORE UPDATE OF state ON change FOR EACH ROW EXECUTE FUNCTION mark_transition();
--> statement-breakpoint
CREATE UNIQUE INDEX usage_dimensions ON usage_total (organization_id,day,project_id,agent_id,requested_by,model) NULLS NOT DISTINCT;
--> statement-breakpoint
-- Retention deletes individual calls, never their historical totals. CodingTool corrections
-- replace one subtotal, so subtract the old contribution before adding the new one.
CREATE FUNCTION total_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item usage_record;
  sign int;
BEGIN
  FOR sign IN SELECT unnest(CASE WHEN TG_OP='UPDATE' THEN ARRAY[-1,1] ELSE ARRAY[1] END) LOOP
    IF sign=-1 THEN item := OLD; ELSE item := NEW; END IF;
    INSERT INTO usage_total AS t
    SELECT item.organization_id,item.project_id,(item.created_at AT TIME ZONE 'utc')::date,
      j.agent_id,coalesce(j.requested_by,'lictory:'||(j.requester->>'id')),item.model,sign*item.input_tokens,sign*item.cached_input_tokens,
      sign*item.cache_write_tokens,sign*item.output_tokens,sign*coalesce(item.cost_micro_usd,0),
      sign,sign*(item.cost_micro_usd IS NULL)::int,sign*item.estimated::int,sign*item.unpriced_micro_usd
    FROM job j WHERE j.organization_id=item.organization_id AND j.id=item.job_id
    ON CONFLICT (organization_id,day,project_id,agent_id,requested_by,model) DO UPDATE SET
      input_tokens=t.input_tokens+excluded.input_tokens,cached_input_tokens=t.cached_input_tokens+excluded.cached_input_tokens,
      cache_write_tokens=t.cache_write_tokens+excluded.cache_write_tokens,output_tokens=t.output_tokens+excluded.output_tokens,
      cost_micro_usd=t.cost_micro_usd+excluded.cost_micro_usd,calls=t.calls+excluded.calls,
      unpriced=t.unpriced+excluded.unpriced,estimated=t.estimated+excluded.estimated,
      unpriced_micro_usd=t.unpriced_micro_usd+excluded.unpriced_micro_usd;
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER total_usage AFTER INSERT OR UPDATE ON usage_record FOR EACH ROW EXECUTE FUNCTION total_usage();
