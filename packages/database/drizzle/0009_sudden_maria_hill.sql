ALTER TABLE `server_tunnels` ADD `ngrok_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `vps_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `vps_port` integer;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `upnp_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `upnp_ports` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `real_ips` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `real_ips_applied` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `real_ips_bind` text;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `e4mc_address` text;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `bedrock_port` integer;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `playit_bedrock_id` text;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `playit_bedrock_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `server_tunnels` ADD `playit_bedrock_address` text;