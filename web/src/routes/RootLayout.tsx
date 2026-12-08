import { Outlet, useMatch, useLocation } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { AddRepositoryProvider, AppShell } from "@/components/AppShell";
import { hostProfile } from "@/host";

export function RootLayout() {
  const map = useMatch({ from: "/$owner/$repo", shouldThrow: false, select: () => true });
  const pathname = useLocation({ select: location => location.pathname });
  const mainRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [pathname]);

  if (hostProfile?.embedded === true) {
    return <AddRepositoryProvider><Outlet /></AddRepositoryProvider>;
  }

  return (
    <AddRepositoryProvider>
      <div data-ui-shell className="flex h-full flex-col bg-[var(--chrome)] text-[var(--on)]">
        <AppShell />
        <main ref={mainRef} className={map ? "relative min-h-0 flex-1" : "flex min-h-0 flex-1 flex-col overflow-y-auto"}>
          <Outlet />
        </main>
      </div>
    </AddRepositoryProvider>
  );
}
