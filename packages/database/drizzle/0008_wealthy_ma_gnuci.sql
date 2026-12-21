CREATE TABLE `hosts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`public_key` text,
	`key_fingerprint` text,
	`pairing_token_hash` text,
	`pairing_expires_at` integer,
	`agent_version` text,
	`runtime_protocol` integer,
	`runtime_build` text,
	`host_info_json` text,
	`isolation_json` text,
	`limits_json` text,
	`last_seen_at` integer,
	`last_error` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO `hosts` (`id`, `name`, `kind`, `status`, `enabled`, `created_at`, `updated_at`) VALUES ('local', 'This machine', 'local', 'online', 1, CAST(strftime('%s', 'now') AS integer) * 1000, CAST(strftime('%s', 'now') AS integer) * 1000);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_host_metric_buckets` (
	`host_id` text DEFAULT 'local' NOT NULL,
	`resolution` integer NOT NULL,
	`ts` integer NOT NULL,
	`cpu_sum` real DEFAULT 0 NOT NULL,
	`cpu_n` integer DEFAULT 0 NOT NULL,
	`cpu_max` real,
	`memory_used_sum` real DEFAULT 0 NOT NULL,
	`memory_used_n` integer DEFAULT 0 NOT NULL,
	`memory_used_max` real,
	`memory_total` real,
	`disk_used_sum` real DEFAULT 0 NOT NULL,
	`disk_used_n` integer DEFAULT 0 NOT NULL,
	`disk_used_max` real,
	`disk_total` real,
	PRIMARY KEY(`host_id`, `resolution`, `ts`)
);
--> statement-breakpoint
INSERT INTO `__new_host_metric_buckets`("host_id", "resolution", "ts", "cpu_sum", "cpu_n", "cpu_max", "memory_used_sum", "memory_used_n", "memory_used_max", "memory_total", "disk_used_sum", "disk_used_n", "disk_used_max", "disk_total") SELECT 'local', "resolution", "ts", "cpu_sum", "cpu_n", "cpu_max", "memory_used_sum", "memory_used_n", "memory_used_max", "memory_total", "disk_used_sum", "disk_used_n", "disk_used_max", "disk_total" FROM `host_metric_buckets`;--> statement-breakpoint
DROP TABLE `host_metric_buckets`;--> statement-breakpoint
ALTER TABLE `__new_host_metric_buckets` RENAME TO `host_metric_buckets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `jobs` ADD `host_id` text;--> statement-breakpoint
ALTER TABLE `servers` ADD `host_id` text DEFAULT 'local' NOT NULL;