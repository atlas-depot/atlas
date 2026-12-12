import { type ReactNode, type Ref, useLayoutEffect, useRef } from "react";
import { ChatCircleIcon } from "@phosphor-icons/react/dist/csr/ChatCircle";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { NoteIcon } from "@phosphor-icons/react/dist/csr/Note";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { ListIcon } from "@phosphor-icons/react/dist/csr/List";
import { SidebarIcon } from "@phosphor-icons/react/dist/csr/Sidebar";
import { Button } from "@/components/ui/button";

export type NavigatorView = "notes" | "search";

export function WorkspaceNavigation({
  view,
  collapsed,
  drawer = false,
  chatOpen,
  chatAvailable,
  searchAvailable,
  newNoteDisabled,
  newNoteRef,
  chatLauncherRef,
  onViewChange,
  onToggleNavigation,
  onNewNote,
  onOpenChat,
  account,
  children,
}: {
  /** The signed-in account, kept at the foot of the navigation. */
  account?: ReactNode;
  view: NavigatorView | null;
  collapsed: boolean;
  /** Touch layouts show the navigation as a drawer behind a menu button. */
  drawer?: boolean;
  chatOpen: boolean;
  chatAvailable: boolean;
  searchAvailable: boolean;
  newNoteDisabled: boolean;
  newNoteRef: Ref<HTMLButtonElement>;
  chatLauncherRef: Ref<HTMLButtonElement>;
  onViewChange: (view: NavigatorView | null) => void;
  onToggleNavigation: () => void;
  onNewNote: () => void;
  onOpenChat: () => void;
  children: ReactNode;
}) {
  const notesRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const drawerOpen = drawer && !collapsed;
  // Whatever had focus when the drawer opened, so Escape can hand focus back to it.
  const drawerOpenerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    drawerOpenerRef.current = drawerOpen ? (document.activeElement as HTMLElement | null) : null;
  }, [drawerOpen]);

  function closeDrawer() {
    const opener = drawerOpenerRef.current;
    onToggleNavigation();
    requestAnimationFrame(() => {
      const target =
        opener?.isConnected && opener.getClientRects().length > 0 ? opener : toggleRef.current;
      target?.focus();
    });
  }

  return (
    <aside
      ref={asideRef}
      className="atlas-navigation"
      data-collapsed={collapsed}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if (drawerOpen && event.key === "Tab") {
          // The drawer is modal on touch layouts: Tab cycles inside it, never behind the backdrop.
          const focusable = [
            ...(asideRef.current?.querySelectorAll<HTMLElement>(
              'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
            ) ?? []),
          ].filter((element) => element.getClientRects().length > 0);
          const first = focusable[0];
          const last = focusable.at(-1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
          return;
        }
        if (event.key !== "Escape") return;
        if (drawerOpen) {
          event.preventDefault();
          closeDrawer();
          return;
        }
        if (!view) return;
        event.preventDefault();
        onViewChange(null);
        (view === "notes" ? notesRef : searchRef).current?.focus();
      }}
    >
      {drawer && !collapsed && (
        <button
          type="button"
          className="atlas-drawer-backdrop"
          aria-label="Close navigation"
          tabIndex={-1}
          onClick={onToggleNavigation}
        />
      )}
      <div className="atlas-nav-header">
        <h1 aria-label="Atlas notes" className="atlas-brand">
          <img src="/atlas-mark.svg" alt="" width="26" height="26" />
          <span>Atlas</span>
          <small>Personal</small>
        </h1>
        <Button
          ref={toggleRef}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
          title={collapsed ? "Expand navigation" : "Collapse navigation"}
          onClick={onToggleNavigation}
        >
          {drawer && collapsed ? (
            <ListIcon aria-hidden="true" />
          ) : (
            <SidebarIcon aria-hidden="true" />
          )}
        </Button>
      </div>
      <Button
        ref={newNoteRef}
        type="button"
        variant="outline"
        className="atlas-capture"
        aria-keyshortcuts="Meta+K Control+K"
        title="New note (Ctrl/Cmd+K)"
        disabled={newNoteDisabled}
        onClick={onNewNote}
      >
        <PlusIcon aria-hidden="true" />
        <span>New note</span>
        <kbd aria-hidden="true">⌘K</kbd>
      </Button>
      <nav aria-label="Workspace" className="atlas-nav-content">
        {chatAvailable && (
          <Button
            ref={chatLauncherRef}
            type="button"
            variant="ghost"
            className="atlas-nav-item"
            aria-label={chatOpen ? "Chat" : "Open chat"}
            aria-expanded={chatOpen}
            title="Chat"
            onClick={onOpenChat}
          >
            <ChatCircleIcon aria-hidden="true" />
            <span>Chat</span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          className="atlas-nav-item"
          ref={searchRef}
          aria-expanded={view === "search"}
          aria-controls={view === "search" ? "atlas-navigator" : undefined}
          disabled={!searchAvailable}
          title="Search"
          onClick={() => onViewChange(view === "search" ? null : "search")}
        >
          <MagnifyingGlassIcon aria-hidden="true" />
          <span>Search</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="atlas-nav-item"
          ref={notesRef}
          data-current={view !== "search"}
          aria-expanded={view === "notes"}
          aria-controls={view === "notes" ? "atlas-navigator" : undefined}
          title="Notes"
          onClick={() => onViewChange(view === "notes" ? null : "notes")}
        >
          <NoteIcon aria-hidden="true" />
          <span>Notes</span>
        </Button>
      </nav>
      {children}
      {account && <div className="atlas-nav-footer">{account}</div>}
    </aside>
  );
}
