CREATE TABLE `application_hosts` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`credential` text NOT NULL,
	`ca` text,
	`paused` integer DEFAULT false NOT NULL,
	`info` text,
	`last_seen_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `application_hosts_name_unique` ON `application_hosts` (`name`);--> statement-breakpoint
CREATE TABLE `application_placements` (
	`application_id` text PRIMARY KEY NOT NULL,
	`host_id` text NOT NULL,
	`workload_id` text,
	`node_id` text,
	`secrets` text DEFAULT '[]' NOT NULL,
	`pending` text,
	`observed` text,
	`observed_at` integer,
	FOREIGN KEY (`application_id`) REFERENCES `applications`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `application_placements_workload_idx` ON `application_placements` (`host_id`,`workload_id`);