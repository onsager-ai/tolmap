import { Outlet, useMatch, useLocation } from "@tanstack/react-router";
import { AddRepositoryProvider, AppShell } from "@/components/AppShell";
import { hostProfile } from "@/host";

export function RootLayout() {
  const map = useMatch({ from: "/$owner/$repo", shouldThrow: false, select: () => true });
  const pathname = useLocation({ select: location => location.pathname });

  return (
    <AddRepositoryProvider>
      {map && !hostProfile ? <Outlet /> : (
        <div data-ui-shell className="flex h-full flex-col bg-[var(--chrome)] text-[var(--on)]">
          <AppShell map={map} />
          {map ? (
            <div className="relative min-h-0 flex-1"><Outlet /></div>
          ) : (
            <main key={pathname} className="flex min-h-0 flex-1 flex-col overflow-y-auto"><Outlet /></main>
          )}
        </div>
      )}
    </AddRepositoryProvider>
  );
}
