// 2.17 part 2 — one conversation per person (FR-388–391, V127–V130; plan §4.1, §4.4, §4.6 phases 2–3).
// Panel "conversation" (store), panelArg = conversationArg(party, room): every room I share with one
// person — each appointment, each ride and General — as one scroll, oldest on top, grouped into
// topics. A topic header reads like an email subject (icon, "Childcare · Tue 3 Nov 16:00–19:00", a
// status chip, an arrow that opens the appointment or the ride); an older closed topic is folded to
// one line ("Childcare · 3 Nov — 5 messages, 2 photos") and opens on tap. Inside a topic, besides its
// messages: the session notes and photos of an appointment (the 2.5 feed, fetched here with
// Backend.updates once the topic is open) and thin lines of what happened (requested with its note,
// accepted, changes with their notes, cancelled, settled — `events` from siosia_conversation).
// "Show earlier" pages back; a search filters what is loaded ("Load all" fetches the rest first).
// Writing: the input carries a topic chip ("Re: Childcare · today 16:00") — the topic I came from,
// else the open topic nearest to now, else General; Reply on a closed topic writes into General with
// an about tag (shown under that topic as a later reply). General only with feature "direct" and when
// the server allows it (siosia_direct_room). A link to a room (r:<room>) asks the room whose it is
// (ChatThread.party) and opens that person's conversation at the room's topic; a room whose person is
// gone keeps the 2.15 thread, a gone room says so (the first pages ask for that room as `focus`: a
// closed, empty one is listed too — only one shared with me). While in front it marks every room read, stamps my
// presence (heartbeat), and tells the store its rooms, so no notification arrives for what is on screen.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CHAT_HEARTBEAT_MS, ChatGone, ChatSheet } from "../components/ChatSheet";
import { Icon } from "../components/Icon";
import { PartyAvatar } from "../components/ProfileIcon";
import { Reactions } from "../components/Reactions";
import { Panel, RatingBadge, useBusy } from "../components/ui";
import { rangeTimes, sameDay, timeText, whenText } from "../components/when";
import type { ChatMessage, ChatRoom, Conversation, ConversationEvent, ConversationMessage, ConversationTopic, EventRoom, SessionUpdate } from "../core/types";
import { hasFeature, ServerError } from "../core/types";
import { useI18n } from "../i18n";
import type { MessageKey } from "../i18n/en";
import { conversationArg, parseConversationArg, useApp, useListsKey, usePanelArg, usePanelOnTop, useStore } from "../state/store";
import { localText } from "./Catalog";

type T = (key: MessageKey, vars?: Record<string, string | number>) => string;
const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
/** "Show earlier" pages fetched by themselves to reach the topic a link points at, at most. */
const SEEK_PAGES = 10;
/** "Load all" (search) fetches at most this many pages. */
const ALL_PAGES = 40;
/** A closed topic with nothing written in it for this long starts folded. */
const FOLD_AFTER_MS = 24 * 3600_000;
/** Review of 2.17: the newest messages fetched on a change of my state (the live feed). */
const LIVE_PAGE = 20;
/** Review of 2.17: within this of the end, a new message scrolls into view (else the reader is reading older ones). */
const NEAR_END_PX = 160;

/** The panel: whose conversation the argument names (a person, or a room to ask). */
export function ConversationPanel() {
  const { t } = useI18n();
  const store = useStore();
  const arg = usePanelArg();
  const { party, room, general } = parseConversationArg(arg);
  const [title, setTitle] = useState<string | null>(null);
  return (
    <Panel title={title ?? t("conv.title")} onClose={() => store.closePanel()}>
      {party ? (
        <ConversationView party={party} focus={room} general={general} onTitle={setTitle} />
      ) : room ? (
        <RoomConversation room={room} onTitle={setTitle} />
      ) : (
        <ChatGone room={null} />
      )}
    </Panel>
  );
}

/**
 * A link or a chat button names a room: whose is it (siosia_chat's `party`)? Then that person's
 * conversation at its topic. No person (their profile is gone, or a database before 2.17): the room's
 * own thread, as in 2.15. A gone room (not_found) says so.
 */
function RoomConversation({ room, onTitle }: { room: ChatRoom; onTitle: (s: string | null) => void }) {
  const { t } = useI18n();
  const store = useStore();
  const [state, setState] = useState<{ party: string | null } | "gone" | "failed" | null>(null);
  const ask = useCallback(() => {
    setState(null);
    store.api.chat(room, false).then(
      (th) => setState({ party: th.party ?? null }),
      (e) => setState(e instanceof ServerError && e.code === "not_found" ? "gone" : "failed")
    );
  }, [store, room]);
  useEffect(ask, [ask]);
  if (state === "gone") return <ChatGone room={room} />;
  if (state === "failed")
    return (
      <div className="row spread">
        <p className="form-error">{t("chat.error")}</p>
        <button type="button" className="btn btn-secondary btn-small" onClick={ask}>
          {t("common.retry")}
        </button>
      </div>
    );
  if (!state) return <p className="muted">{t("common.loading")}</p>;
  if (!state.party) return <ChatSheet room={room} />;
  return <ConversationView party={state.party} focus={room} general={false} onTitle={onTitle} />;
}

/** A topic as loaded so far (pages merged): its latest header data and every message seen. */
type Topic = ConversationTopic;
interface Loaded {
  conv: Conversation;
  topics: Map<string, Topic>;
  /** The oldest message time loaded ("Show earlier" asks before it); null = none. */
  cursor: number | null;
  more: boolean;
}

const byTime = (x: ChatMessage, y: ChatMessage) => x.sentAt - y.sentAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);

/** Merges a page into what is loaded: newer data wins, a message moved to another topic leaves the old one. */
export function mergePage(prev: Loaded | null, page: Conversation, older: boolean): Loaded {
  const topics = new Map(prev?.topics ?? []);
  const ids = new Set(page.topics.flatMap((t) => t.messages.map((m) => m.id)));
  for (const [room, t] of topics) if (t.messages.some((m) => ids.has(m.id))) topics.set(room, { ...t, messages: t.messages.filter((m) => !ids.has(m.id)) });
  for (const t of page.topics) {
    const old = topics.get(t.room);
    const msgs = new Map((old?.messages ?? []).map((m) => [m.id, m]));
    for (const m of t.messages) msgs.set(m.id, m);
    topics.set(t.room, { ...(older && old ? old : t), messages: [...msgs.values()].sort(byTime) });
  }
  const pageMin = page.topics.reduce<number | null>((n, t) => t.messages.reduce<number | null>((x, m) => (x === null || m.sentAt < x ? m.sentAt : x), n), null);
  const cursor = prev?.cursor ?? null;
  const keepOlder = !older && prev && cursor !== null && (pageMin === null || cursor <= pageMin);
  return {
    conv: older && prev ? prev.conv : page,
    topics,
    cursor: cursor === null ? pageMin : pageMin === null ? cursor : Math.min(cursor, pageMin),
    more: keepOlder ? prev.more : page.more
  };
}

/** Topics in the order shown: by their newest loaded message, else the event's own time (as the server). */
export function orderTopics(topics: Iterable<Topic>): Topic[] {
  const key = (t: Topic) => (t.messages.length ? t.messages[t.messages.length - 1].sentAt : t.title.at);
  return [...topics].sort((x, y) => key(x) - key(y) || (x.room < y.room ? -1 : x.room > y.room ? 1 : 0));
}

/** The writing target: a room, or General (made on first use) maybe about an event. */
export type Target = { room: ChatRoom; about: null } | { room: "general"; about: EventRoom | null };
const sameTarget = (a: Target | null, b: Target | null) => !!a && !!b && a.room === b.room && a.about === b.about;
const isEventRoom = (r: string): r is EventRoom => r.startsWith("appt:") || r.startsWith("ride:");

/**
 * FR-389: where the input writes by default — the topic I came from when it is writable (closed:
 * General about it, when General may be used), General when the link asked for it, else the open
 * event topic nearest to now, else General, else nowhere (the input says why).
 */
export function defaultTarget(topics: Topic[], writable: readonly ChatRoom[], focus: ChatRoom | null, general: boolean, generalOk: boolean, now: number): Target | null {
  if (focus && writable.includes(focus) && !focus.startsWith("dm:")) return { room: focus, about: null };
  const came = focus ? topics.find((t) => t.room === focus) : null;
  if (came && came.kind !== "general" && generalOk && isEventRoom(came.room)) return { room: "general", about: came.room };
  if ((general || focus?.startsWith("dm:")) && generalOk) return { room: "general", about: null };
  const open = topics.filter((t) => t.kind !== "general" && writable.includes(t.room) && t.startsAt !== null);
  if (open.length) {
    const near = open.reduce((x, y) => (Math.abs((y.startsAt ?? 0) - now) < Math.abs((x.startsAt ?? 0) - now) ? y : x));
    return { room: near.room, about: null };
  }
  return generalOk ? { room: "general", about: null } : null;
}

/** "Childcare" / "Ride" / "General" — what a topic is about, in the viewer's language. */
function topicName(t: Topic, services: { id: string; name: { en: string; pl: string } }[] | undefined, lang: string, tr: T): string {
  if (t.kind === "general") return tr("conv.general");
  if (t.kind === "ride") return tr("messages.ride");
  const e = services?.find((x) => x.id === t.title.serviceId);
  return localText(e?.name, lang) || t.title.serviceId || "";
}

function useTopicWords() {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const services = app.deployment?.services;
  const now = store.serverNow();
  const day = (ms: number) => new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(ms);
  const dayMonth = (ms: number) => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(ms);
  return {
    name: (x: Topic) => topicName(x, services, lang, t),
    /** The header: "Childcare · Tue 3 Nov 16:00–19:00", "Ride · Tue 3 Nov 16:00", "General". */
    header: (x: Topic) => {
      if (x.kind === "general") return t("conv.general");
      const start = x.startsAt ?? x.title.at;
      const times = x.endsAt ? rangeTimes(start, x.endsAt, locale) : timeText(start, locale);
      return `${topicName(x, services, lang, t)} · ${day(start)} ${times}`;
    },
    /** A folded topic: "Childcare · 3 Nov". */
    short: (x: Topic) => (x.kind === "general" ? t("conv.general") : `${topicName(x, services, lang, t)} · ${dayMonth(x.startsAt ?? x.title.at)}`),
    /** The chip: "Childcare · today 16:00". */
    chip: (x: Topic) => (x.kind === "general" ? t("conv.general") : `${topicName(x, services, lang, t)} · ${whenText(x.startsAt ?? x.title.at, now, locale, t)}`),
    when: (ms: number) => (sameDay(ms, now) ? timeText(ms, locale) : whenText(ms, now, locale, t)),
    dayMonth
  };
}

/** One item of a topic's body, in time order. */
type Item = { kind: "msg"; at: number; m: ConversationMessage } | { kind: "event"; at: number; e: ConversationEvent; i: number } | { kind: "update"; at: number; u: SessionUpdate };

function matches(q: string, ...texts: (string | null | undefined)[]): boolean {
  return texts.some((s) => !!s && s.toLocaleLowerCase().includes(q));
}

/**
 * Review of 2.17 (FR-389): the topic a link to a General thread means — the topic of the newest message
 * of theirs written in it (a reply about an event sits under that event), else General itself.
 */
export function focusOfDirect(topics: Iterable<Topic>, focus: ChatRoom | null): ChatRoom | null {
  if (!focus?.startsWith("dm:")) return focus;
  let best: { room: ChatRoom; at: number } | null = null;
  for (const x of topics) for (const m of x.messages) if (m.room === focus && !m.mine && (!best || m.sentAt > best.at)) best = { room: x.room, at: m.sentAt };
  return best?.room ?? focus;
}

export function ConversationView({ party, focus: asked, general, onTitle }: { party: string; focus: ChatRoom | null; general: boolean; onTitle: (s: string | null) => void }) {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const top = usePanelOnTop();
  const slotArg = usePanelArg();
  const words = useTopicWords();
  const [data, setData] = useState<Loaded | null>(null);
  /** The topic the link points at — a General link: where its newest message of theirs is shown (decided once, on the first page). */
  const [picked, setPicked] = useState<ChatRoom | null | undefined>(asked?.startsWith("dm:") ? undefined : asked);
  if (picked === undefined && data) setPicked(focusOfDirect(data.topics.values(), asked));
  const focus = picked === undefined ? asked : picked;
  const inputRef = useRef<HTMLInputElement>(null);
  /** Review of 2.17: what a screen reader announces — a message of theirs that just came in, nothing else. */
  const [announce, setAnnounce] = useState("");
  const [failed, setFailed] = useState(false);
  const [gone, setGone] = useState(false);
  const goneRef = useRef(false);
  const loadedRef = useRef(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  /** Whether a topic starts folded — decided the first time it is seen (read marks must not fold it later). */
  const folds = useRef(new Map<string, boolean>());
  const [feeds, setFeeds] = useState<Record<string, { n: number; items: SessionUpdate[] }>>({});
  const [q, setQ] = useState("");
  const [paging, setPaging] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [text, setText] = useState("");
  const [busy, run, error, setError] = useBusy();
  const generalOk = hasFeature(app.deployment, "direct") && !!data?.conv.canDirect;
  const topRef = useRef(top);
  topRef.current = top;
  /** FR-389: the room I came from — each first page asks for it, so a closed, empty one still shows (the server lists it only when shared). */
  const focusRef = useRef(focus);
  focusRef.current = focus;

  // An OLDER closed topic folds: closed, not General, not the one the link named, nothing unread and
  // nothing written in it for a day (a later reply just read — opening marks it read — stays open).
  // Review of 2.17 (V127): "unread" as the page was asked for — the first open marks everything read
  // before it counts, so unreadBefore (what I had not seen yet) decides.
  const fold = useCallback(
    (x: Topic) => {
      if (!folds.current.has(x.room)) {
        const last = x.messages.length ? x.messages[x.messages.length - 1].sentAt : x.title.at;
        const unseen = Math.max(x.unread, x.unreadBefore ?? 0);
        folds.current.set(x.room, !x.open && x.kind !== "general" && x.room !== focus && unseen === 0 && last < store.serverNow() - FOLD_AFTER_MS);
      }
      return folds.current.get(x.room)!;
    },
    [focus, store]
  );

  const load = useCallback(
    async (opts: { markRead: boolean; refresh?: boolean; limit?: number }) => {
      if (goneRef.current) return;
      try {
        const page = await store.api.conversation(party, { markRead: opts.markRead, limit: opts.limit, focus: focusRef.current });
        loadedRef.current = true;
        setData((d) => mergePage(d, page, false));
        setFailed(false);
        if (opts.refresh) store.requestRefresh(0);
      } catch (e) {
        if (!loadedRef.current && e instanceof ServerError && e.code === "not_found") {
          goneRef.current = true;
          setGone(true);
          return;
        }
        setFailed(true);
      }
    },
    [store, party]
  );

  const dataRef = useRef<Loaded | null>(null);
  dataRef.current = data;
  const earlier = useCallback(async (): Promise<boolean> => {
    const d = dataRef.current;
    if (!d?.more || d.cursor === null) return false;
    const page = await store.api.conversation(party, { before: d.cursor });
    const next = mergePage(d, page, true);
    dataRef.current = next;
    setData(next);
    return next.more;
  }, [store, party]);

  // First load (read while in front), then again on every change of my state.
  const first = useRef(true);
  const listsKey = useListsKey();
  useEffect(() => {
    const mark = visible() && topRef.current;
    void load({ markRead: mark, refresh: mark && first.current });
    first.current = false;
  }, [load, listsKey]);
  // Back on top (a panel over it closed): read again.
  useEffect(() => {
    if (top && loadedRef.current && visible()) void load({ markRead: true, refresh: true });
  }, [top, load]);
  // The heartbeat: read marks + presence in every room while in front (FR-222, V48, V130).
  useEffect(() => {
    if (gone || !top) return;
    const id = setInterval(() => {
      if (visible()) void load({ markRead: true, limit: 1 });
    }, CHAT_HEARTBEAT_MS);
    const seen = () => {
      if (visible()) void load({ markRead: true, refresh: true });
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [load, gone, top]);

  const conv = data?.conv ?? null;
  useEffect(() => onTitle(conv ? conv.other.nickname : null), [conv, onTitle]);
  const topics = useMemo(() => (data ? orderTopics(data.topics.values()) : []), [data]);
  const writable = conv?.writable ?? [];
  const roomsKey = [...new Set([...topics.map((x) => x.room), ...writable])].sort().join(",");

  // V130: the rooms on screen — the service worker's question "is this room in front?" says yes.
  // Review of 2.17: and every room this conversation holds, on top or not — a chat button or a link for
  // one of them comes back here instead of stacking a second copy (store.openChat).
  const screenKey = useRef({});
  useEffect(() => {
    const key = screenKey.current;
    store.showRooms(key, top && roomsKey ? roomsKey.split(",") : null);
    store.holdRooms(key, slotArg, roomsKey ? roomsKey.split(",") : null);
    return () => {
      store.showRooms(key, null);
      store.holdRooms(key, slotArg, null);
    };
  }, [store, top, roomsKey, slotArg]);

  // Live messages: ONE small page of the whole conversation on each change of my state (review of
  // 2.17: never one thread fetch per open topic), merged in; read at once while in front.
  useEffect(() => {
    if (gone || typeof store.api.onMyChanges !== "function") return;
    let off = false;
    let busy = false;
    let again = false;
    const pull = async () => {
      if (!topRef.current) return; // under another panel: it reloads when back on top
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const mark = visible() && topRef.current;
          const page = await store.api.conversation(party, { markRead: mark, limit: LIVE_PAGE, focus: focusRef.current }).catch(() => null);
          if (off || !page) return;
          const known = new Set([...(dataRef.current?.topics.values() ?? [])].flatMap((x) => x.messages.map((m) => m.id)));
          const fresh = page.topics.some((x) => x.messages.some((m) => !m.mine && !known.has(m.id)));
          setData((d) => (d ? mergePage(d, page, false) : d));
          if (mark && fresh) store.requestRefresh(0);
        } while (again && !off);
      } finally {
        busy = false;
      }
    };
    const unsub = store.api.onMyChanges(() => void pull());
    return () => {
      off = true;
      unsub();
    };
  }, [store, party, gone]);

  // The default topic of the input, once loaded (and again when the one chosen can no longer be written).
  const fixedTarget = useRef(false);
  useEffect(() => {
    if (!data) return;
    const ok = (x: Target | null) =>
      !!x && (x.room === "general" ? generalOk && (!x.about || data.topics.has(x.about)) : data.conv.writable.includes(x.room));
    if (fixedTarget.current && ok(target)) return;
    const d = defaultTarget(topics, data.conv.writable, focus, general, generalOk, store.serverNow());
    fixedTarget.current = true;
    if (!sameTarget(d, target)) setTarget(d);
  }, [data, topics, focus, general, generalOk, target, store]);

  // A link to a topic not on the first page: page back to it (a few pages at most).
  const seeking = useRef(0);
  useEffect(() => {
    if (!data || !focus || data.topics.has(focus) || !data.more || seeking.current >= SEEK_PAGES) return;
    seeking.current++;
    void earlier().catch(() => {});
  }, [data, focus, earlier]);

  // The session notes and photos of each open appointment topic (2.5 feed), fetched when it shows.
  const searching = q.trim().length > 0;
  const shownAppts = topics.filter((x) => x.appointmentId && (x.updates ?? 0) > 0 && (searching || !fold(x) || expanded.has(x.room)));
  const feedKey = shownAppts.map((x) => `${x.appointmentId}:${x.updates}`).join(",");
  useEffect(() => {
    if (!feedKey) return;
    for (const part of feedKey.split(",")) {
      const [id, n] = part.split(":");
      if (feeds[id]?.n === Number(n)) continue;
      store.api.updates(id, false).then(
        (f) => setFeeds((all) => ({ ...all, [id]: { n: Number(n), items: f.items } })),
        () => {}
      );
    }
    // feeds is read, not followed: each count is fetched once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, feedKey]);

  // Scroll: to the topic the link named, else to the newest, once loaded.
  const scrolled = useRef(false);
  const heads = useRef(new Map<string, HTMLElement>());
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!data || scrolled.current) return;
    const el = focus ? heads.current.get(focus) : null;
    if (focus && !el && data.more && seeking.current < SEEK_PAGES) return;
    scrolled.current = true;
    if (el) el.scrollIntoView?.({ block: "start" });
    else end.current?.scrollIntoView?.({ block: "end" });
  }, [data, focus]);

  // Review of 2.17: a message sent, or one that came in while the reader was at the end, scrolls into
  // view (its topic moves to the end: the newest message is last) — never left behind the composer.
  // One that came in from them is announced to a screen reader, and nothing else is.
  const newest = useMemo(() => {
    let n: ConversationMessage | null = null;
    for (const x of data?.topics.values() ?? []) for (const m of x.messages) if (!n || m.sentAt > n.sentAt || (m.sentAt === n.sentAt && m.id > n.id)) n = m;
    return n;
  }, [data]);
  const lastNewest = useRef<string | null | undefined>(undefined);
  const sentRef = useRef(false);
  const nearEnd = useRef(true);
  useEffect(() => {
    const before = lastNewest.current;
    lastNewest.current = newest?.id ?? null;
    if (!scrolled.current || before === undefined || !newest || newest.id === before) return;
    if (sentRef.current || nearEnd.current) end.current?.scrollIntoView?.({ block: "end" });
    sentRef.current = false;
    if (!newest.mine && conv) setAnnounce(`${conv.other.nickname}: ${newest.text}`);
  }, [newest, conv]);
  const shownNow = !!data;
  useEffect(() => {
    if (!shownNow || typeof IntersectionObserver === "undefined" || !end.current) return;
    const io = new IntersectionObserver(([e]) => (nearEnd.current = e.isIntersecting), { rootMargin: `0px 0px ${NEAR_END_PX}px 0px` });
    io.observe(end.current);
    return () => io.disconnect();
  }, [shownNow]);

  // Review of 2.17: a chat button or a link for a room this conversation holds came back here (store.openChat):
  // its topic, unfolded, and the input on it — once this conversation is on top again.
  const wanted = useRef<ChatRoom | null>(null);
  const showTopic = useCallback(
    (room: ChatRoom) => {
      const d = dataRef.current;
      if (!d) return;
      const want = focusOfDirect(d.topics.values(), room) ?? room;
      setExpanded((s) => new Set(s).add(want));
      const ok = hasFeature(app.deployment, "direct") && d.conv.canDirect;
      const tgt = defaultTarget(orderTopics(d.topics.values()), d.conv.writable, want, false, ok, store.serverNow());
      if (tgt) {
        fixedTarget.current = true;
        setTarget(tgt);
      }
      requestAnimationFrame(() => heads.current.get(want)?.scrollIntoView?.({ block: "start" }));
    },
    [app.deployment, store]
  );
  useEffect(
    () =>
      store.onTopicFocus((arg, room) => {
        if (arg !== slotArg) return;
        if (topRef.current) showTopic(room);
        else wanted.current = room;
      }),
    [store, slotArg, showTopic]
  );
  useEffect(() => {
    if (top && wanted.current) {
      const room = wanted.current;
      wanted.current = null;
      showTopic(room);
    }
  }, [top, showTopic]);

  const react = async (m: ChatMessage, emoji: string | null) => {
    const x = await store.api.reactMessage(m.id, emoji);
    setData((d) => {
      if (!d) return d;
      const topics = new Map(d.topics);
      for (const [room, y] of topics) if (y.messages.some((z) => z.id === x.id)) topics.set(room, { ...y, messages: y.messages.map((z) => (z.id === x.id ? { ...x, later: z.later } : z)) });
      return { ...d, topics };
    });
  };

  const send = () => {
    const body = text.trim();
    if (!body || !target || !data) return;
    void run(async () => {
      try {
        let room: ChatRoom;
        if (target.room === "general") {
          const g = data.conv.writable.find((r) => r.startsWith("dm:")) ?? (await store.api.directRoom(party));
          room = g;
        } else room = target.room;
        const m = await store.api.sendMessage(room, body, target.room === "general" ? target.about : null);
        setText("");
        sentRef.current = true; // it scrolls into view once shown
        const into = target.room === "general" ? (target.about ?? room) : room;
        setData((d) => {
          if (!d) return d;
          const x = d.topics.get(into);
          if (!x) return d;
          // (the live feed may have put it under General already: it goes under its topic only)
          const topics = new Map([...d.topics].map(([r, y]) => [r, y.messages.some((z) => z.id === m.id) ? { ...y, messages: y.messages.filter((z) => z.id !== m.id) } : y]));
          topics.set(into, { ...x, messages: [...x.messages.filter((y) => y.id !== m.id), { ...m, later: !!target.about }].sort(byTime) });
          return { ...d, topics };
        });
        // A General thread made just now: its topic comes with the next page.
        if (!data.topics.has(into)) await load({ markRead: false });
        if (target.about) setExpanded((s) => new Set(s).add(target.about!));
      } catch (e) {
        if (e instanceof ServerError && e.code === "too_many") return setError(t("chat.tooMany"));
        if (e instanceof ServerError && e.code === "no_thread") return setError(t("err.no_thread"));
        if (e instanceof ServerError && e.code === "illegal_transition") {
          await load({ markRead: false });
          return setError(t("chat.closed"));
        }
        throw e;
      }
    });
  };

  const loadAll = async () => {
    setPaging(true);
    try {
      for (let i = 0; i < ALL_PAGES && (await earlier()); i++) {
        /* page by page until nothing older is left */
      }
    } catch {
      setFailed(true);
    } finally {
      setPaging(false);
    }
  };

  if (gone) return <ChatGone room={focus} />;
  if (failed && !data)
    return (
      <div className="row spread">
        <p className="form-error">{t("chat.error")}</p>
        <button type="button" className="btn btn-secondary btn-small" onClick={() => void load({ markRead: visible() && top })}>
          {t("common.retry")}
        </button>
      </div>
    );
  if (!data || !conv) return <p className="muted">{t("common.loading")}</p>;

  const ql = q.trim().toLocaleLowerCase();
  const bodyOf = (x: Topic): Item[] => {
    const items: Item[] = [
      ...x.messages.map((m): Item => ({ kind: "msg", at: m.sentAt, m })),
      ...(x.events ?? []).map((e, i): Item => ({ kind: "event", at: e.at, e, i })),
      ...(x.appointmentId ? (feeds[x.appointmentId]?.items ?? []) : []).map((u): Item => ({ kind: "update", at: u.createdAt, u }))
    ];
    const kept = ql
      ? items.filter((it) =>
          it.kind === "msg" ? matches(ql, it.m.text) : it.kind === "update" ? matches(ql, it.u.text, it.u.kid?.name) : matches(ql, it.e.note)
        )
      : items;
    return kept.sort((a, b) => a.at - b.at);
  };
  const shown = topics.map((x) => ({ x, items: bodyOf(x) })).filter((s) => !ql || s.items.length > 0 || matches(ql, words.header(s.x)));
  const options = topics.filter((x) => x.kind !== "general" && writable.includes(x.room));
  const dmTopic = topics.find((x) => x.kind === "general");
  const replyable = (x: Topic) => (x.open && writable.includes(x.room) ? true : x.kind !== "general" && generalOk);
  const reply = (x: Topic) => {
    if (x.kind === "general") setTarget({ room: "general", about: null });
    else if (writable.includes(x.room)) setTarget({ room: x.room, about: null });
    else if (isEventRoom(x.room)) {
      setTarget({ room: "general", about: x.room });
      setExpanded((s) => new Set(s).add(x.room));
    }
    fixedTarget.current = true;
    // (this conversation's own input: a copy under another panel has one too — review of 2.17)
    inputRef.current?.focus();
  };
  const refold = (room: string) => {
    folds.current.set(room, true);
    setExpanded((s) => {
      const c = new Set(s);
      c.delete(room);
      return c;
    });
  };
  const targetKey = (x: Target | null) => (x ? `${x.room}|${x.about ?? ""}` : "");
  const aboutTopic = target?.room === "general" && target.about ? data.topics.get(target.about) : null;
  const noTarget = !target;

  return (
    <div className="conv" data-testid="conversation">
      <div className="chat-head row" data-testid="chat-other">
        <PartyAvatar p={conv.other} />
        <strong>{conv.other.nickname}</strong>
        <RatingBadge rating={conv.other.rating} />
      </div>
      <div className="row conv-search">
        <Icon name="search" className="ico-inline" />
        <input
          type="search"
          value={q}
          placeholder={t("conv.search")}
          aria-label={t("conv.search")}
          onChange={(e) => setQ(e.target.value)}
          data-testid="conv-search"
        />
        {searching && data.more && (
          <button type="button" className="btn btn-secondary btn-small" disabled={paging} onClick={() => void loadAll()} data-testid="conv-load-all">
            {t("conv.loadAll")}
          </button>
        )}
      </div>
      {!searching && data.more && (
        <button
          type="button"
          className="btn btn-secondary btn-small conv-earlier"
          disabled={paging}
          onClick={() => {
            setPaging(true);
            void earlier()
              .catch(() => setFailed(true))
              .finally(() => setPaging(false));
          }}
          data-testid="conv-earlier"
        >
          {t("conv.earlier")}
        </button>
      )}
      {focus && !data.topics.has(focus) && !data.more && (
        <p className="muted small" data-testid="conv-focus-gone">
          {t(focus.startsWith("ride:") ? "chat.goneRide" : focus.startsWith("appt:") ? "chat.goneAppt" : "chat.gone")}
        </p>
      )}
      {searching && shown.length === 0 && (
        <p className="muted" data-testid="conv-no-match">
          {t("conv.noMatch")}
        </p>
      )}
      {!searching && topics.length === 0 && (
        <p className="muted" data-testid="conv-empty">
          {t("chat.empty")}
        </p>
      )}
      {/* review of 2.17: only a message of theirs that just came in is read out — not pages, notes or folds */}
      <p className="sr-only" role="status" aria-live="polite" data-testid="conv-announce">
        {announce}
      </p>
      <ol className="conv-topics" data-testid="conv-topics">
        {shown.map(({ x, items }) => {
          const folded = !searching && fold(x) && !expanded.has(x.room);
          const n = x.count ?? x.messages.length;
          const p = x.photos ?? 0;
          return (
            <li
              key={x.room}
              className={`conv-topic${folded ? " folded" : ""}`}
              data-testid="conv-topic"
              data-room={x.room}
              ref={(el) => {
                if (el) heads.current.set(x.room, el);
                else heads.current.delete(x.room);
              }}
            >
              {folded ? (
                <button
                  type="button"
                  className="conv-fold chat-row"
                  onClick={() => setExpanded((s) => new Set(s).add(x.room))}
                  aria-expanded="false"
                  data-testid="conv-fold"
                >
                  <Icon name={x.kind === "ride" ? "car" : "calendar"} />
                  <span className="chat-row-text">
                    <span>
                      {t("conv.folded", {
                        title: words.short(x),
                        count: n === 1 ? t("conv.messagesOne") : t("conv.messages", { n }),
                        photos: p ? `, ${p === 1 ? t("conv.photosOne") : t("conv.photos", { n: p })}` : ""
                      })}
                    </span>
                  </span>
                  <span className="chat-row-side">{x.unread > 0 && <span className="badge badge-accent">{x.unread}</span>}</span>
                </button>
              ) : (
                <>
                  <TopicHead
                    x={x}
                    words={words}
                    canReply={replyable(x)}
                    onReply={() => reply(x)}
                    onFold={!x.open && x.kind !== "general" && !searching ? () => refold(x.room) : undefined}
                  />
                  <ol className="chat-thread conv-thread" data-testid="conv-thread">
                    {items.length === 0 && (
                      <li className="muted small chat-empty" data-testid="conv-topic-empty">
                        {t("chat.empty")}
                      </li>
                    )}
                    {items.map((it) =>
                      it.kind === "msg" ? (
                        <Bubble key={it.m.id} m={it.m} other={conv.other.nickname} open={x.open || it.m.room.startsWith("dm:")} when={words.when} onReact={react} />
                      ) : it.kind === "event" ? (
                        <EventLine key={`e${it.i}`} e={it.e} other={conv.other.nickname} when={words.when} dayMonth={words.dayMonth} />
                      ) : (
                        <UpdateLine key={`u${it.u.id}`} u={it.u} when={words.when} />
                      )
                    )}
                  </ol>
                </>
              )}
            </li>
          );
        })}
      </ol>
      <div ref={end} className="chat-end" aria-hidden="true" />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {noTarget && (
        <p className="muted small" data-testid="conv-why">
          {hasFeature(app.deployment, "direct") ? t("err.no_thread") : t("conv.noOpen", { name: conv.other.nickname })}
        </p>
      )}
      <form
        className="chat-compose conv-compose"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {target && (
          <label className="conv-chip">
            <span className="sr-only">{t("conv.topic")}</span>
            <select
              value={targetKey(target)}
              onChange={(e) => {
                const [room, about] = e.target.value.split("|");
                fixedTarget.current = true;
                setTarget(room === "general" ? { room: "general", about: about && isEventRoom(about) ? about : null } : { room: room as ChatRoom, about: null });
              }}
              data-testid="conv-topic-chip"
            >
              {options.map((x) => (
                <option key={x.room} value={`${x.room}|`}>
                  {t("conv.re", { topic: words.chip(x) })}
                </option>
              ))}
              {aboutTopic && (
                <option value={targetKey(target)}>{t("conv.reGeneral", { topic: words.short(aboutTopic) })}</option>
              )}
              {generalOk && <option value="general|">{dmTopic ? t("conv.general") : t("conv.generalNew")}</option>}
            </select>
          </label>
        )}
        <div className="row">
          <input
            ref={inputRef}
            value={text}
            maxLength={500}
            placeholder={t("chat.placeholder")}
            aria-label={t("chat.placeholder")}
            disabled={noTarget || busy}
            onChange={(e) => setText(e.target.value)}
            autoComplete="off"
            data-testid="chat-input"
          />
          <button type="submit" className="btn btn-primary" disabled={noTarget || busy || !text.trim()} data-testid="chat-send">
            {t("chat.send")}
          </button>
        </div>
      </form>
    </div>
  );
}

const STATUS_CHIP: Record<string, string> = { planned: "chip chip-info", now: "chip chip-ok", done: "chip", cancelled: "chip chip-warn" };

function TopicHead({ x, words, canReply, onReply, onFold }: { x: Topic; words: ReturnType<typeof useTopicWords>; canReply: boolean; onReply: () => void; onFold?: () => void }) {
  const { t } = useI18n();
  const store = useStore();
  const open = x.appointmentId ? () => store.openPanel("appointment", x.appointmentId) : x.rideId ? () => store.openPanel("ride", x.rideId) : null;
  return (
    <div className="conv-head row" data-testid="conv-head">
      <Icon name={x.kind === "ride" ? "car" : x.kind === "general" ? "chat" : "calendar"} className="ico-inline" />
      <strong className="conv-title" data-testid="conv-title">
        {onFold ? (
          <button type="button" className="btn-link conv-title-btn" onClick={onFold} aria-expanded="true" data-testid="conv-unfold">
            {words.header(x)}
          </button>
        ) : (
          words.header(x)
        )}
      </strong>
      {x.status && (
        <span className={STATUS_CHIP[x.status] ?? "chip"} data-testid="conv-status">
          {t(`conv.status.${x.status}` as MessageKey)}
        </span>
      )}
      {x.unread > 0 && (
        <span className="badge badge-accent" data-testid="conv-unread">
          {x.unread}
        </span>
      )}
      <span className="conv-head-actions row">
        {canReply && (
          <button type="button" className="btn btn-secondary btn-small" onClick={onReply} data-testid="conv-reply">
            {t("conv.reply")}
          </button>
        )}
        {open && (
          <button type="button" className="icon-btn" onClick={open} aria-label={t(x.appointmentId ? "conv.openAppt" : "conv.openRide")} data-testid="conv-open">
            <Icon name="chevron" />
          </button>
        )}
      </span>
    </div>
  );
}

function Bubble({ m, other, open, when, onReact }: { m: ConversationMessage; other: string; open: boolean; when: (ms: number) => string; onReact: (m: ChatMessage, e: string | null) => Promise<unknown> }) {
  const { t } = useI18n();
  return (
    <li className={`chat-msg ${m.mine ? "mine" : "theirs"}${m.later ? " later" : ""}`} data-testid={m.mine ? "chat-msg-mine" : "chat-msg-theirs"}>
      <span className="sr-only">{m.mine ? t("chat.you") : other}: </span>
      <span className="chat-bubble">{m.text}</span>
      <span className="chat-meta muted">
        {when(m.sentAt)}
        {m.later && (
          <span data-testid="conv-later">
            {" "}
            · {t("conv.later")}
          </span>
        )}
        {m.mine && m.readAt !== null && (
          <span className="chat-read" data-testid="chat-read">
            {" "}
            · ✓✓ {t("chat.read")}
          </span>
        )}
      </span>
      <Reactions reactions={m.reactions} onReact={open && m.reactions ? (e) => onReact(m, e) : undefined} testId="chat-react" />
    </li>
  );
}

/** The words of an event line ("Siosia accepted", "Moved to Wed 4 Nov, 16:00", "Settled 16 Nov"). */
export function eventText(e: ConversationEvent, other: string, t: T, when: (ms: number) => string, dayMonth: (ms: number) => string): string {
  const who = (me: MessageKey, them: MessageKey) => (e.by === "me" ? t(me) : t(them, { name: other }));
  switch (e.kind) {
    case "requested":
      return who("conv.ev.requestedMe", "conv.ev.requestedThem");
    case "accepted":
      return who("conv.ev.acceptedMe", "conv.ev.acceptedThem");
    case "cancelled":
      return e.by === "system" || e.by === null ? t("conv.ev.cancelled") : who("conv.ev.cancelledMe", "conv.ev.cancelledThem");
    case "settled":
      return t("conv.ev.settled", { date: dayMonth(e.at) });
    case "change": {
      const c = e.change;
      if (!c) return "";
      // 2.18 (FR-400): "it did not take place" — said, agreed, or turned down
      if (c.kind === "not_held") {
        if (c.status === "accepted") return t("conv.ev.notHeld");
        if (c.status === "declined") return t("conv.ev.notHeldDeclined");
        return e.by === "me" ? t("conv.ev.notHeldMe") : t("conv.ev.notHeldThem", { name: other });
      }
      const what = c.kind === "length" ? t("common.minutes", { m: c.minutes ?? c.durationMin }) : when(c.startsAt);
      if (c.status === "accepted") return t(c.kind === "length" ? "conv.ev.lengthSet" : "conv.ev.moved", { what });
      if (c.status === "declined") return t("conv.ev.declined", { what });
      // (review of 2.17: a length says what it is — "proposed a length of 210 min")
      if (c.kind === "length") return e.by === "me" ? t("conv.ev.proposedLengthMe", { what }) : t("conv.ev.proposedLengthThem", { name: other, what });
      return e.by === "me" ? t("conv.ev.proposedMe", { what }) : t("conv.ev.proposedThem", { name: other, what });
    }
  }
}

function EventLine({ e, other, when, dayMonth }: { e: ConversationEvent; other: string; when: (ms: number) => string; dayMonth: (ms: number) => string }) {
  const { t } = useI18n();
  return (
    <li className="conv-event muted small" data-testid="conv-event" data-kind={e.kind}>
      <span>{eventText(e, other, t, when, dayMonth)}</span>
      {e.note && <span className="conv-note"> {t("conv.note", { note: e.note })}</span>}
      <span className="chat-meta"> · {when(e.at)}</span>
    </li>
  );
}

function UpdateLine({ u, when }: { u: SessionUpdate; when: (ms: number) => string }) {
  const { t } = useI18n();
  return (
    <li className="conv-update" data-testid="conv-update">
      <span className="muted small">
        {u.mine ? t("chat.you") : u.author.nickname}
        {u.kid ? ` · ${u.kid.name}` : ""} · {when(u.createdAt)}
      </span>
      {u.text && <span className="feed-text">{u.text}</span>}
      {u.photo && (
        <span className="feed-photo">
          <img src={u.photo} alt={t("conv.photo")} loading="lazy" data-testid="conv-photo" />
        </span>
      )}
    </li>
  );
}

/**
 * 2.17 (FR-391): "Message" on a person one may write to outside an event (a family member, the other
 * side of a contract) — their conversation, writing in General. Only with features "conversations"
 * and "direct"; the conversation says why when the server does not allow General.
 */
export function MessageButton({ party, name, testId }: { party: string | null | undefined; name: string; testId?: string }) {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const arg = conversationArg(party, "general");
  if (!arg || !hasFeature(app.deployment, "conversations") || !hasFeature(app.deployment, "direct")) return null;
  return (
    <button
      type="button"
      className="btn btn-secondary btn-small chat-btn"
      aria-label={t("conv.messageTo", { name })}
      onClick={() => store.openPanel("conversation", arg)}
      data-testid={testId ?? "message-person"}
    >
      <Icon name="chat" className="ico-inline" /> {t("conv.message")}
    </button>
  );
}
