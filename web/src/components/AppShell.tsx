import "./repository.css";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { hostProfile, personalWeb } from "@/host";
import { PersonalRepositorySheet } from "@/components/PersonalRepositorySheet";
import { TolmapLogo } from "@/components/TolmapLogo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { HostActions, HostActionLink } from "@/components/HostActions";
import { AddRepositorySheet } from "@/components/AddRepositorySheet";

const AddRepositoryContext = createContext<() => void>(() => {});
export function AddRepositoryProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const href = useLocation({ select: location => location.href });
  const marker = hostProfile?.onboarding?.open_sheet_parameter;
  useEffect(() => {
    if (marker && new URL(href, window.location.origin).searchParams.get(marker) === "1") setOpen(true);
  }, [href, marker]);
  function close() {
    setOpen(false);
    if (marker) {
      const url = new URL(window.location.href);
      url.searchParams.delete(marker);
      window.history.replaceState(window.history.state, "", url);
    }
  }
  return <AddRepositoryContext.Provider value={() => setOpen(true)}>{children}{open && hostProfile?.onboarding && (personalWeb ? <PersonalRepositorySheet onClose={close} /> : <AddRepositorySheet onClose={close} />)}</AddRepositoryContext.Provider>;
}

export function useAddRepository() { return useContext(AddRepositoryContext); }

export function AddRepositoryButton({ compact = false }: { compact?: boolean } = {}) {
  const open = useAddRepository();
  if (!hostProfile?.onboarding) return null;
  return <button type="button" className={`repo-control ${compact ? "app-add-repository" : ""}`} aria-label="Add repository" onClick={open}>{compact && <span className="app-add-icon" aria-hidden="true">+</span>}<span className={compact ? "app-add-label" : undefined}>Add repository</span></button>;
}

export function FirstRepositoryAction() {
  const install = hostProfile?.onboarding?.install;
  return install ? <HostActionLink action={install} className="repo-control repo-control-primary">Connect GitHub</HostActionLink> : <AddRepositoryButton />;
}

export function AppShell({ map }: { map?: boolean }) {
  return (
    <header data-app-shell className={map
      ? "border-b border-[var(--rule)] px-4 py-2"
      : "relative z-10 shrink-0 border-b border-[var(--rule)] px-5 pb-2 pt-[max(8px,env(safe-area-inset-top))]"}>
      <div data-ui-topbar className={map ? "app-shell" : "app-shell mx-auto max-w-[760px]"}>
        <nav data-ui-navigation aria-label="Primary" className="shrink-0">
          <Link to="/" aria-label="tolmap home" className={map ? "block" : "flex min-h-11 items-center"}><TolmapLogo className="h-7 w-auto" /></Link>
        </nav>
        {hostProfile && <span data-host-workspace className="app-workspace text-small text-[var(--dim)]">{hostProfile.workspace}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-2 py-1">
          {!hostProfile?.onboarding?.install && <AddRepositoryButton compact />}
          <HostActions />
          <ThemeToggle className="repo-control repo-control-icon" />
        </div>
      </div>
    </header>
  );
}
