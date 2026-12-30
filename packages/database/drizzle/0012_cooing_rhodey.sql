CREATE TABLE `application_backups` (
	`id` text PRIMARY KEY NOT NULL,
	`application_id` text NOT NULL,
	`filename` text NOT NULL,
	`storage_key` text NOT NULL,
	`size` integer DEFAULT 0 NOT NULL,
	`sha256` text,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`note` text,
	`revision_id` text,
	`created_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE INDEX `application_backups_idx` ON `application_backups` (`application_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `application_metric_buckets` (
	`application_id` text NOT NULL,
	`resolution` integer NOT NULL,
	`ts` integer NOT NULL,
	`cpu_sum` real DEFAULT 0 NOT NULL,
	`cpu_n` integer DEFAULT 0 NOT NULL,
	`cpu_max` real,
	`memory_sum` real DEFAULT 0 NOT NULL,
	`memory_n` integer DEFAULT 0 NOT NULL,
	`memory_max` real,
	`rx_bytes` real DEFAULT 0 NOT NULL,
	`tx_bytes` real DEFAULT 0 NOT NULL,
	PRIMARY KEY(`application_id`, `resolution`, `ts`)
);
--> statement-breakpoint
CREATE INDEX `application_metric_buckets_age_idx` ON `application_metric_buckets` (`resolution`,`ts`);--> statement-breakpoint
CREATE TABLE `application_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`application_id` text NOT NULL,
	`number` integer NOT NULL,
	`definition` text NOT NULL,
	`images` text NOT NULL,
	`reason` text NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`actor` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`application_id`) REFERENCES `applications`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `application_revisions_number_idx` ON `application_revisions` (`application_id`,`number`);--> statement-breakpoint
CREATE TABLE `application_secrets` (
	`application_id` text NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`application_id`, `name`),
	FOREIGN KEY (`application_id`) REFERENCES `applications`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `application_tunnels` (
	`application_id` text NOT NULL,
	`port` text NOT NULL,
	`provider` text NOT NULL,
	`public_port` integer,
	`address` text,
	`mapped` text,
	PRIMARY KEY(`application_id`, `port`, `provider`),
	FOREIGN KEY (`application_id`) REFERENCES `applications`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `applications` (
	`id` text PRIMARY KEY NOT NULL,
	`host_id` text DEFAULT 'local' NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`source` text NOT NULL,
	`blueprint` text,
	`definition` text NOT NULL,
	`revision_id` text,
	`volumes` text DEFAULT '{}' NOT NULL,
	`auto_start` integer DEFAULT true NOT NULL,
	`desired_running` integer DEFAULT false NOT NULL,
	`last_status` text DEFAULT 'stopped' NOT NULL,
	`last_error` text,
	`updates` text DEFAULT '{}' NOT NULL,
	`updates_checked_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `registries` (
	`id` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`username` text NOT NULL,
	`token` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `registries_host_unique` ON `registries` (`host`);--> statement-breakpoint
ALTER TABLE `events` ADD `application_id` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `application_id` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `application_id` text;