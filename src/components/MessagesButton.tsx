// 2.15 (FR-351): the Messages icon next to the bell on every header — S1, P1/C1/H1 pages, panels and
// the map's top bar — with the unread count of all my threads; a tap opens Messages. Only once the
// database lists threads (feature "chats", V89): before that the headers stay as they were.
// (Not in ui.tsx: the Messages panel itself is built from ui.tsx's Panel.)

import { hasFeature } from "../core/types";
import { useI18n } from "../i18n";
import { useApp, useStore } from "../state/store";
import { Icon } from "./Icon";

export function MessagesButton() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  if (!app.profile || !hasFeature(app.deployment, "chats") || app.panel === "messages") return null;
  const n = app.my?.unreadChats ?? 0;
  return (
    <div className="msgs">
      <button
        type="button"
        className="icon-btn bell-btn"
        aria-label={n ? t("messages.openUnread", { n }) : t("messages.open")}
        onClick={() => store.openPanel("messages")}
        data-testid="messages-open"
      >
        <Icon name="chat" />
        {n > 0 && (
          <span className="bell-badge" data-testid="messages-badge">
            {n > 99 ? "99+" : n}
          </span>
        )}
      </button>
    </div>
  );
}
