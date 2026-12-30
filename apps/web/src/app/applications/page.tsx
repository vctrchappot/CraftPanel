import { AppShell } from "@/components/shell";
import { ApplicationsView } from "@/components/applications/list";

export const metadata = { title: "Applications" };
export default function Page() {
  return (
    <AppShell>
      <ApplicationsView />
    </AppShell>
  );
}
