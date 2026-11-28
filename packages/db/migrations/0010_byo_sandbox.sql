CREATE TABLE `sandbox_account` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`ciphertext` text NOT NULL,
	`iv` text NOT NULL,
	`hint` text NOT NULL,
	`snapshot_state` text NOT NULL,
	`snapshot_error` text,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sandbox_account_user_uq` ON `sandbox_account` (`user_id`);--> statement-breakpoint
ALTER TABLE `run` ADD `sandbox` text;