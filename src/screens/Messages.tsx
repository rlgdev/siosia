// 2.15 Messages (FR-349, FR-351, V99): every thread I have, grouped by person — photo, name, the last
// line with what it is about ("Childcare · Tue 3 Nov: See you at four"), when, the unread count; a
// person opens their chats (one per appointment or ride, newest first, a closed one marked read
// only), and a chat opens the thread (the chat panel over this one, so ← comes back here).
// Panel "messages": panelArg null = the people; "p:<public id>" = that person's chats ("r:<room>"
// for someone whose profile is gone — found by a room of theirs). Only with feature "chats" (V89).
// 2.17 (FR-391): with feature "conversations" a person opens their one conversation (panel
// "conversation"); a person whose profile is gone keeps the list of their chats.

import { useCallback, useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { PartyAvatar } from "../components/ProfileIcon";
import { Panel } from "../components/ui";
import { sameDay, timeText } from "../components/when";
import type { CatalogEntry, ChatEntry, ChatTopic } from "../core/types";
import { hasFeature } from "../core/types";
import { useI18n } from "../i18n";
import { conversationArg, useApp, useListsKey, usePanelArg, useStore } from "../state/store";
import { localText } from "./Catalog";

/** "Childcare · Tue 3 Nov" / "Ride · Tue 3 Nov" / "General" (2.17) — what a room is about, in the viewer's language. */
export function topicTitle(topic: ChatTopic, services: CatalogEntry[] | undefined, lang: string, locale: string, ride: string, general = "General"): string {
  if (topic.kind === "general") return general;
  const date = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(topic.at);
  if (topic.kind === "ride") return `${ride} · ${date}`;
  const e = services?.find((x) => x.id === topic.serviceId);
  return `${localText(e?.name, lang) || topic.serviceId || ""} · ${date}`;
}

/** The panel argument that opens one person's chats. */
export const personArg = (c: ChatEntry): string => (c.party ? `p:${c.party}` : `r:${c.rooms[0]?.room ?? c.last.room}`);
const isPerson = (c: ChatEntry, arg: string) => (arg.startsWith("p:") ? c.party === arg.slice(2) : arg.startsWith("r:") && c.rooms.some((r) => r.room === arg.slice(2)));

export function MessagesPanel() {
  const { t } = useI18n();
  const panelArg = usePanelArg();
  const store = useStore();
  const arg = panelArg ?? "";
  const [list, setList] = useState<ChatEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      store.api.chats().then(
        (l) => (setList(l), setFailed(false)),
        () => setFailed(true)
      ),
    [store]
  );
  // Again on every change of my state (a new message, a thread read on another phone).
  const listsKey = useListsKey();
  useEffect(() => {
    void load();
  }, [load, listsKey]);
  const person = arg ? (list?.find((c) => isPerson(c, arg)) ?? null) : null;
  return (
    <Panel title={person ? person.other.nickname : t("messages.title")} onClose={() => store.closePanel()}>
      <div className="stack" data-testid="messages">
        {failed && !list ? (
          <div className="row spread">
            <p className="form-error">{t("messages.error")}</p>
            <button type="button" className="btn btn-secondary btn-small" onClick={() => void load()}>
              {t("common.retry")}
            </button>
          </div>
        ) : !list ? (
          <p className="muted">{t("common.loading")}</p>
        ) : arg ? (
          person ? (
            <PersonChats c={person} />
          ) : (
            <p className="muted" data-testid="messages-gone">
              {t("messages.gone")}
            </p>
          )
        ) : list.length === 0 ? (
          <p className="muted" data-testid="messages-empty">
            {t("messages.empty")}
          </p>
        ) : (
          <ul className="chat-list" data-testid="messages-people">
            {list.map((c) => (
              <Person key={personArg(c)} c={c} />
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}

function useWhen(): (ms: number) => string {
  const { locale } = useI18n();
  const store = useStore();
  const now = store.serverNow();
  return (ms) => (sameDay(ms, now) ? timeText(ms, locale) : new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(ms));
}

function Unread({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <span className="badge badge-accent" data-testid="messages-unread">
      {n}
    </span>
  );
}

function Person({ c }: { c: ChatEntry }) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const when = useWhen();
  const title = topicTitle(c.last.topic, app.deployment?.services, lang, locale, t("messages.ride"), t("conv.general"));
  // 2.17 (FR-391): their one conversation; before it (or without their profile) their chats, one per appointment or ride.
  const conv = hasFeature(app.deployment, "conversations") ? conversationArg(c.party) : null;
  const open = () => (conv ? store.openPanel("conversation", conv) : store.openPanel("messages", personArg(c)));
  return (
    <li>
      <button type="button" className="chat-row" onClick={open} data-testid="messages-person">
        <PartyAvatar p={c.other} />
        <span className="chat-row-text">
          <strong>{c.other.nickname}</strong>
          <small className="muted">{title}</small>
          <span className={c.unread ? "" : "muted"}>{c.last.mine ? t("messages.you", { text: c.last.text }) : c.last.text}</span>
        </span>
        <span className="chat-row-side">
          <small className="muted">{when(c.last.at)}</small>
          <Unread n={c.unread} />
        </span>
      </button>
    </li>
  );
}

function PersonChats({ c }: { c: ChatEntry }) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const when = useWhen();
  return (
    <>
      <p className="row" data-testid="messages-with">
        <PartyAvatar p={c.other} />
        <span>{t("messages.with", { name: c.other.nickname })}</span>
      </p>
      <ul className="chat-list" data-testid="messages-rooms">
        {c.rooms.map((r) => (
          <li key={r.room}>
            <button type="button" className="chat-row" onClick={() => store.openChat(r.room)} data-testid="messages-room">
              <Icon name={r.topic.kind === "ride" ? "car" : r.topic.kind === "general" ? "chat" : "calendar"} />
              <span className="chat-row-text">
                <strong>{topicTitle(r.topic, app.deployment?.services, lang, locale, t("messages.ride"), t("conv.general"))}</strong>
                {!r.open && <small className="muted">{t("messages.readOnly")}</small>}
              </span>
              <span className="chat-row-side">
                <small className="muted">{when(r.at)}</small>
                <Unread n={r.unread} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
