import { AppShell } from "@/components/shell";
import { ApplicationWorkspace } from "@/components/applications/workspace";

export const metadata = { title: "Application" };
export default function Page() {
  return (
    <AppShell>
      <ApplicationWorkspace />
    </AppShell>
  );
}
