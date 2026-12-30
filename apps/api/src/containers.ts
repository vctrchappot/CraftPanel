import { ContainerService, CONTAINER_PROTOCOL, DockerEngine } from "@craftpanel/containers";

/**
 * Entry point of the container service (`craftpanel-containers.service`), the only process that may use Docker.
 * Its settings come from a file only root can change (/etc/craftpanel/containers.env), never from the dashboard.
 */
if (process.argv.includes("--protocol")) console.log(`craftpanel-containers-v${CONTAINER_PROTOCOL}`);
else {
  const env = process.env;
  const socket = env.CRAFTPANEL_CONTAINERS_SOCKET ?? "/run/craftpanel-containers/control.sock";
  const engine = new DockerEngine({
    socket: env.CRAFTPANEL_DOCKER_SOCKET ?? "/var/run/docker.sock",
    instance: env.CRAFTPANEL_CONTAINERS_INSTANCE ?? "default",
    hostFolders: (env.CRAFTPANEL_CONTAINERS_HOST_FOLDERS ?? "").split(":").map((s) => s.trim()).filter((s) => s.startsWith("/") && s !== "/"),
  });
  const service = new ContainerService(engine, socket);
  const stop = () => void service.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  service.listen()
    .then(() => engine.tidy().catch(() => undefined))
    .then(() => console.log(`CraftPanel container service protocol ${CONTAINER_PROTOCOL} ready (${socket})`))
    .catch((err) => { console.error("Container service failed to start:", err); process.exit(1); });
}
