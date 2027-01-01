import { useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { UserCircleIcon } from "@phosphor-icons/react/dist/csr/UserCircle";
import type { SessionUser } from "../../shared/auth";
import { Button } from "@/components/ui/button";
import { NotesWorkspace } from "@/notes/NotesWorkspace";
import { parseInternalNoteHref } from "@/notes/note-metadata";
import type { NotesStore } from "@/notes/notes-store";
import { createNoteSearchClient, type NoteSearchClient } from "@/notes/note-search-store";
import { createConversationClient, type ConversationClient } from "@/notes/conversation-store";
import { createSessionClient } from "./session";
import { SignInLink } from "./SignInLink";
import { createOrganizeClient, type OrganizeClient } from "@/notes/organize-store";

const sessionClient = createSessionClient();
const organizeClient = createOrganizeClient();
const noteSearchClient = createNoteSearchClient();
const conversationClient = createConversationClient();

type SessionState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "ready"; user: SessionUser }
  | { kind: "failed" };

/** Production shell. The demo editor stays independent of browser authentication. */
export function AuthenticatedNotes({ store }: { store: NotesStore }) {
  // Keep portaled menus and dialogs in the same theme as their workspace.
  useEffect(() => {
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    const updateTheme = () =>
      document.documentElement.classList.toggle("dark", systemTheme.matches);
    updateTheme();
    systemTheme.addEventListener("change", updateTheme);
    return () => {
      systemTheme.removeEventListener("change", updateTheme);
      document.documentElement.classList.remove("dark");
    };
  }, []);
  const [session, setSession] = useState<SessionState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const requestId = useRef(0);
  const verifiedUserId = useRef<string | null>(null);
  const accountId = session.kind === "ready" ? session.user.id : null;
  const [sessionCheck, setSessionCheck] = useState<"checking" | "verified" | "failed">("checking");
  // The ref closes the gap before React renders the disabled controls on focus.
  const guardedStore = useMemo<NotesStore>(() => {
    const requireVerified = () => {
      if (accountId === null || verifiedUserId.current !== accountId)
        throw new Error("Confirm your session before requesting notes.");
    };
    return {
      list: async () => {
        requireVerified();
        return store.list();
      },
      read: async (id, options) => {
        requireVerified();
        return store.read(id, options);
      },
      create: async (input, key) => {
        requireVerified();
        return store.create(input, key);
      },
      update: async (...args) => {
        requireVerified();
        return store.update(...args);
      },
      history: async (...args) => {
        requireVerified();
        return store.history(...args);
      },
      readHistory: async (...args) => {
        requireVerified();
        return store.readHistory(...args);
      },
      restoreHistory: async (...args) => {
        requireVerified();
        return store.restoreHistory(...args);
      },
      delete: async (id, etag) => {
        requireVerified();
        return store.delete(id, etag);
      },
    };
  }, [store, accountId]);

  const organizer = useMemo<OrganizeClient>(() => {
    const verified = () => {
      if (accountId === null || verifiedUserId.current !== accountId)
        throw new Error("Confirm your session before requesting AI drafts.");
    };
    return {
      list: async (...args) => {
        verified();
        return organizeClient.list(...args);
      },
      start: async (...args) => {
        verified();
        return organizeClient.start(...args);
      },
      startRun: async (...args) => {
        verified();
        return organizeClient.startRun(...args);
      },
      listRecoverableRequests: async () => {
        verified();
        return organizeClient.listRecoverableRequests();
      },
      recoverRequest: async (...args) => {
        verified();
        return organizeClient.recoverRequest(...args);
      },
      readRun: async (...args) => {
        verified();
        return organizeClient.readRun(...args);
      },
      cancel: async (...args) => {
        verified();
        return organizeClient.cancel(...args);
      },
      stream: async (...args) => {
        verified();
        return organizeClient.stream(...args);
      },
      handoff: async (...args) => {
        verified();
        return organizeClient.handoff(...args);
      },
      enhance: async (...args) => {
        verified();
        return organizeClient.enhance(...args);
      },
      readEnhanced: async (...args) => {
        verified();
        return organizeClient.readEnhanced(...args);
      },
      readEnhancedVersion: async (...args) => {
        verified();
        return organizeClient.readEnhancedVersion(...args);
      },
      updateEnhanced: async (...args) => {
        verified();
        return organizeClient.updateEnhanced(...args);
      },
      readDraft: async (...args) => {
        verified();
        return organizeClient.readDraft(...args);
      },
      updateDraft: async (...args) => {
        verified();
        return organizeClient.updateDraft(...args);
      },
      discard: async (...args) => {
        verified();
        return organizeClient.discard(...args);
      },
      save: async (...args) => {
        verified();
        return organizeClient.save(...args);
      },
    };
  }, [accountId]);

  const search = useMemo<NoteSearchClient>(() => {
    const verified = () => {
      if (accountId === null || verifiedUserId.current !== accountId)
        throw new Error("Confirm your session before searching notes.");
    };
    return {
      search: async (query, limit, mode) => {
        verified();
        return noteSearchClient.search(query, limit, mode);
      },
    };
  }, [accountId]);

  const conversations = useMemo<ConversationClient>(() => {
    const verified = () => {
      if (accountId === null || verifiedUserId.current !== accountId)
        throw new Error("Confirm your session before requesting conversations.");
    };
    return {
      list: async (...args) => {
        verified();
        return conversationClient.list(...args);
      },
      create: async (...args) => {
        verified();
        return conversationClient.create(...args);
      },
      read: async (...args) => {
        verified();
        return conversationClient.read(...args);
      },
      messages: async (...args) => {
        verified();
        return conversationClient.messages(...args);
      },
      researchRequests: async (...args) => {
        verified();
        return conversationClient.researchRequests(...args);
      },
      decideResearch: async (...args) => {
        verified();
        return conversationClient.decideResearch(...args);
      },
      delete: async (...args) => {
        verified();
        return conversationClient.delete(...args);
      },
      send: async (...args) => {
        verified();
        return conversationClient.send(...args);
      },
      updateNoteDraft: async (...args) => {
        verified();
        return conversationClient.updateNoteDraft(...args);
      },
      reviewNoteEdit: async (...args) => {
        verified();
        return conversationClient.reviewNoteEdit(...args);
      },
      regenerate: async (...args) => {
        verified();
        return conversationClient.regenerate(...args);
      },
      stop: async (...args) => {
        verified();
        return conversationClient.stop(...args);
      },
      resume: async (...args) => {
        verified();
        return conversationClient.resume(...args);
      },
      stream: async (...args) => {
        verified();
        return conversationClient.stream(...args);
      },
    };
  }, [accountId]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      const id = ++requestId.current;
      verifiedUserId.current = null;
      setSessionCheck("checking");
      void (async () => {
        try {
          const user = await sessionClient.read();
          if (active && id === requestId.current) {
            verifiedUserId.current = user?.id ?? null;
            setSessionCheck("verified");
            setSession((current) => {
              if (
                current.kind === "ready" &&
                user &&
                current.user.id !== user.id &&
                parseInternalNoteHref(window.location.pathname)
              ) {
                window.history.replaceState(null, "", "/");
              }
              return user ? { kind: "ready", user } : { kind: "signed-out" };
            });
          }
        } catch {
          if (active && id === requestId.current) {
            setSessionCheck("failed");
            setSession((current) =>
              current.kind === "ready" || current.kind === "signed-out"
                ? current
                : { kind: "failed" },
            );
          }
        }
      })();
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      verifiedUserId.current = null;
      window.removeEventListener("focus", refresh);
    };
  }, [attempt]);

  useEffect(() => {
    if (session.kind !== "signed-out") return;
    const path = window.location.pathname;
    const query = parseInternalNoteHref(path) ? `?returnTo=${encodeURIComponent(path)}` : "";
    window.location.replace(`/api/auth/login${query}`);
  }, [session.kind]);

  if (session.kind === "loading" || session.kind === "signed-out") return null;

  if (session.kind === "failed") {
    return (
      <main className="notes-workspace space-y-5 p-4 sm:p-6">
        <h1 className="text-2xl font-semibold">Atlas notes</h1>
        <p role="alert">Could not check your session. Check your connection and try again.</p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => {
              setSession({ kind: "loading" });
              setAttempt((value) => value + 1);
            }}
          >
            Retry
          </Button>
          <SignInLink>Sign in</SignInLink>
        </div>
      </main>
    );
  }

  return (
    <div className="notes-workspace">
      {sessionCheck === "failed" && (
        <div className="space-y-3 px-4 pt-4 sm:px-6">
          <p role="alert">
            Could not confirm your session. Your draft is preserved; note requests are paused.
          </p>
          <Button onClick={() => setAttempt((value) => value + 1)}>Retry session check</Button>
        </div>
      )}
      <NotesWorkspace
        key={session.user.id}
        draftOwnerId={session.user.id}
        account={
          <Popover.Root>
            <Popover.Trigger
              render={<Button type="button" size="icon" variant="ghost" />}
              aria-label={`Account, ${session.user.email}`}
              title="Account"
            >
              <UserCircleIcon aria-hidden="true" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="bottom" align="end" sideOffset={4} className="z-50">
                <Popover.Popup className="workspace-account-menu" aria-label="Account">
                  <p>{session.user.email}</p>
                  <form method="post" action="/api/auth/logout">
                    <Button type="submit" variant="ghost">
                      Sign out
                    </Button>
                  </form>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        }
        store={guardedStore}
        organizer={organizer}
        search={search}
        conversations={conversations}
        requestsEnabled={sessionCheck === "verified"}
      />
    </div>
  );
}
