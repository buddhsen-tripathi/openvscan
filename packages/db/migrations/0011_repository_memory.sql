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
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_finding_repo_fp_uq` ON `memory_finding` (`repository_id`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `memory_finding_repo_status_idx` ON `memory_finding` (`repository_id`,`status`,`last_seen_at`);--> statement-breakpoint
CREATE INDEX `memory_finding_repo_path_idx` ON `memory_finding` (`repository_id`,`file_path`);--> statement-breakpoint
CREATE TABLE `memory_settings` (
	`repository_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade
);
