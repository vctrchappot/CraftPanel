import { AppShell } from "@/components/shell";
import { CreateApplication } from "@/components/applications/create";

export const metadata = { title: "New application" };
export default function Page() {
  return (
    <AppShell>
      <CreateApplication />
    </AppShell>
  );
}
