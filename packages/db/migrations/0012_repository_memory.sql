CREATE TABLE `memory_event` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`type` text NOT NULL,
	`source_id` text,
	`pr_number` integer,
	`commit_sha` text,
	`actor_id` text,
	`data` text,
	`observed_at` integer NOT NULL,
	`idempotency_key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_event_key_uq` ON `memory_event` (`repository_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `memory_event_repo_idx` ON `memory_event` (`repository_id`,`observed_at`);--> statement-breakpoint
CREATE TABLE `memory_evidence` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`version` integer NOT NULL,
	`kind` text NOT NULL,
	`relation` text DEFAULT 'supports' NOT NULL,
	`pr_number` integer,
	`commit_sha` text,
	`fingerprint` text,
	`path` text,
	`start_line` integer,
	`end_line` integer,
	`note` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `memory_item`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `memory_evidence_item_idx` ON `memory_evidence` (`item_id`);--> statement-breakpoint
CREATE INDEX `memory_evidence_path_idx` ON `memory_evidence` (`path`);--> statement-breakpoint
CREATE TABLE `memory_extraction` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`pull_request_id` text NOT NULL,
	`pr_number` integer NOT NULL,
	`run_id` text NOT NULL,
	`agent` text NOT NULL,
	`agent_model` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`candidates` integer,
	`rejected` text,
	`error` text,
	`requested_by` text NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`pull_request_id`) REFERENCES `pull_request`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_extraction_pr_uq` ON `memory_extraction` (`pull_request_id`);--> statement-breakpoint
CREATE TABLE `memory_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`version` integer,
	`action` text NOT NULL,
	`actor_id` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `memory_feedback_target_idx` ON `memory_feedback` (`target_type`,`target_id`);--> statement-breakpoint
CREATE TABLE `memory_finding` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`source` text NOT NULL,
	`rule_id` text,
	`cwe` text,
	`title` text NOT NULL,
	`severity` text NOT NULL,
	`file_path` text,
	`ai_verdict` text,
	`seen_in_diff` integer DEFAULT false NOT NULL,
	`introduced_pr_number` integer,
	`status` text DEFAULT 'open' NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`first_run_id` text NOT NULL,
	`last_run_id` text NOT NULL,
	`run_count` integer DEFAULT 1 NOT NULL,
	`pr_numbers` text DEFAULT '[]' NOT NULL,
	`recurrences` integer DEFAULT 0 NOT NULL,
	`resolution` text,
	`resolved_at` integer,
	`resolved_pr_number` integer,
	`resolved_commit_sha` text,
	`human_verdict` text,
	`human_verdict_by` text,
	`human_verdict_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_finding_repo_fp_uq` ON `memory_finding` (`repository_id`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `memory_finding_repo_status_idx` ON `memory_finding` (`repository_id`,`status`,`last_seen_at`);--> statement-breakpoint
CREATE INDEX `memory_finding_repo_path_idx` ON `memory_finding` (`repository_id`,`file_path`);--> statement-breakpoint
CREATE TABLE `memory_item` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`type` text NOT NULL,
	`status` text NOT NULL,
	`current_version` integer DEFAULT 1 NOT NULL,
	`scope_paths` text DEFAULT '[]' NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`dedupe_key` text,
	`first_seen_at` integer NOT NULL,
	`last_verified_at` integer,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_item_dedupe_uq` ON `memory_item` (`repository_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `memory_item_repo_status_idx` ON `memory_item` (`repository_id`,`status`,`type`);--> statement-breakpoint
CREATE TABLE `memory_settings` (
	`repository_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`auto_learn` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `memory_version` (
	`item_id` text NOT NULL,
	`version` integer NOT NULL,
	`statement` text NOT NULL,
	`rationale` text,
	`confidence` text NOT NULL,
	`producer` text NOT NULL,
	`actor_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`item_id`, `version`),
	FOREIGN KEY (`item_id`) REFERENCES `memory_item`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `pull_request` ADD `closed_at` integer;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `merge_commit_sha` text;