CREATE TABLE `server_tunnels` (
	`server_id` text PRIMARY KEY NOT NULL,
	`playit_tunnel_id` text,
	`playit_enabled` integer DEFAULT false NOT NULL,
	`playit_address` text,
	`manual_address` text,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade
);
