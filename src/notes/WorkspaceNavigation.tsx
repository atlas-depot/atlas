import { type ReactNode, type Ref, useRef } from "react";
import { ChartBarIcon } from "@phosphor-icons/react/dist/csr/ChartBar";
import { ChatCircleIcon } from "@phosphor-icons/react/dist/csr/ChatCircle";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { FolderIcon } from "@phosphor-icons/react/dist/csr/Folder";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { GraphIcon } from "@phosphor-icons/react/dist/csr/Graph";
import { LockSimpleIcon } from "@phosphor-icons/react/dist/csr/LockSimple";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { NoteIcon } from "@phosphor-icons/react/dist/csr/Note";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { QuestionIcon } from "@phosphor-icons/react/dist/csr/Question";
import { ShareIcon } from "@phosphor-icons/react/dist/csr/Share";
import { SidebarIcon } from "@phosphor-icons/react/dist/csr/Sidebar";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";
import { TrayIcon } from "@phosphor-icons/react/dist/csr/Tray";
import { UsersIcon } from "@phosphor-icons/react/dist/csr/Users";
import { Button } from "@/components/ui/button";

export type NavigatorView = "notes" | "search";

const topItems = [
  { label: "Today", icon: SunIcon },
  { label: "Capture", icon: TrayIcon },
];
const memoryItems = [
  { label: "Documents", icon: FileTextIcon },
  { label: "People", icon: UsersIcon },
  { label: "Projects", icon: FolderIcon },
];

function LockedItem({ label, icon: Icon }: { label: string; icon: typeof NoteIcon }) {
  return (
    <span
      className="atlas-nav-item atlas-nav-locked"
      aria-disabled="true"
      title={`${label} is coming soon`}
    >
      <Icon aria-hidden="true" />
      <span>{label}</span>
      <LockSimpleIcon aria-hidden="true" className="atlas-nav-lock" />
    </span>
  );
}

export function WorkspaceNavigation({
  view,
  collapsed,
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
  children,
}: {
  view: NavigatorView | null;
  collapsed: boolean;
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

  return (
    <aside
      className="atlas-navigation"
      data-collapsed={collapsed}
      onKeyDown={(event) => {
        if (!view || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        onViewChange(null);
        (view === "notes" ? notesRef : searchRef).current?.focus();
      }}
    >
      <div className="atlas-nav-header">
        <h1 aria-label="Atlas notes" className="atlas-brand">
          <img src="/atlas-mark.svg" alt="" width="26" height="26" />
          <span>Atlas</span>
          <small>Personal</small>
        </h1>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
          title={collapsed ? "Expand navigation" : "Collapse navigation"}
          onClick={onToggleNavigation}
        >
          <SidebarIcon aria-hidden="true" />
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
        <span>Capture or ask</span>
        <kbd aria-hidden="true">⌘K</kbd>
      </Button>
      <nav aria-label="Workspace" className="atlas-nav-content">
        {topItems.map((item) => (
          <LockedItem key={item.label} {...item} />
        ))}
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
        <LockedItem label="Insights" icon={ChartBarIcon} />
        <p className="atlas-nav-group">Memory</p>
        <LockedItem label="Graph" icon={GraphIcon} />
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
        {memoryItems.map((item) => (
          <LockedItem key={item.label} {...item} />
        ))}
        <p className="atlas-nav-group">Shared</p>
        <LockedItem label="Shared Spaces" icon={ShareIcon} />
      </nav>
      {children}
      <div className="atlas-nav-footer">
        <LockedItem label="Settings" icon={GearIcon} />
        <LockedItem label="Help" icon={QuestionIcon} />
      </div>
    </aside>
  );
}
