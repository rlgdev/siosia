// 2.17 → 2.19 — one conversation per person (FR-388, FR-389, FR-391, FR-410, V127–V130, V146).
// Panel "conversation" (store), panelArg = conversationArg(party, room): every room I share with one
// person — each appointment, each ride and General — as ONE plain chat, oldest on top. 2.19 (FR-410,
// the owner: "dividing it via events is too complex"): no topics, no folds, no topic chip — the
// messages of all the rooms in time order, a divider for each day ("Today", "Yesterday", "Tue 3 Nov")
// and a small label where an event starts ("Childcare · 16:00–19:00", it opens the appointment or the
// ride). A series (its appointments and their rides) is labelled once, as its main event — where its
// first loaded date starts ("Learning · series"). "Show earlier" pages back; a search filters what is
// loaded ("Search everything" fetches the rest first).
// Writing goes where it went in 2.17 (defaultTarget): the room I came from while it is open, else
// General about it, else the open event nearest to now, else General. General only with feature
// "direct" and when the server allows it (siosia_direct_room). A link to a room (r:<room>) asks the
// room whose it is (ChatThread.party) and opens that person's conversation scrolled to that room; a
// room whose person is gone keeps the 2.15 thread, a gone room says so. While in front it marks every
// room read, stamps my presence (heartbeat), and tells the store its rooms, so no notification arrives
// for what is on screen.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CHAT_HEARTBEAT_MS, ChatGone, ChatSheet } from "../components/ChatSheet";
import { Icon } from "../components/Icon";
import { PartyAvatar } from "../components/ProfileIcon";
import { Reactions } from "../components/Reactions";
import { Panel, RatingBadge, useBusy } from "../components/ui";
import { dayKey, daysFrom, rangeTimes, sameDay, timeText, whenText } from "../components/when";
import type { ChatMessage, ChatRoom, Conversation, ConversationEvent, ConversationMessage, ConversationTopic, EventRoom } from "../core/types";
import { hasFeature, ServerError } from "../core/types";
import { useI18n } from "../i18n";
import type { MessageKey } from "../i18n/en";
import { conversationArg, parseConversationArg, useApp, useListsKey, usePanelArg, usePanelOnTop, useStore } from "../state/store";
import { localText } from "./Catalog";

type T = (key: MessageKey, vars?: Record<string, string | number>) => string;
const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
/** "Show earlier" pages fetched by themselves to reach the room a link points at, at most. */
const SEEK_PAGES = 10;
/** "Search everything" fetches at most this many pages. */
const ALL_PAGES = 40;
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
 * conversation at that room. No person (their profile is gone, or a database before 2.17): the room's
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

/** A room as loaded so far (pages merged): its latest data and every message seen. */
type Topic = ConversationTopic;
interface Loaded {
  conv: Conversation;
  topics: Map<string, Topic>;
  /** The oldest message time loaded ("Show earlier" asks before it); null = none. */
  cursor: number | null;
  more: boolean;
}

const byTime = (x: ChatMessage, y: ChatMessage) => x.sentAt - y.sentAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);

/** Merges a page into what is loaded: newer data wins, a message moved to another room's topic leaves the old one. */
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

/** Rooms by their newest loaded message, else the event's own time (as the server). */
export function orderTopics(topics: Iterable<Topic>): Topic[] {
  const key = (t: Topic) => (t.messages.length ? t.messages[t.messages.length - 1].sentAt : t.title.at);
  return [...topics].sort((x, y) => key(x) - key(y) || (x.room < y.room ? -1 : x.room > y.room ? 1 : 0));
}

/** The writing target: a room, or General (made on first use) maybe about an event. */
export type Target = { room: ChatRoom; about: null } | { room: "general"; about: EventRoom | null };
const sameTarget = (a: Target | null, b: Target | null) => !!a && !!b && a.room === b.room && a.about === b.about;
const isEventRoom = (r: string): r is EventRoom => r.startsWith("appt:") || r.startsWith("ride:");

/**
 * FR-389: where the input writes — the room I came from when it is writable (closed: General about
 * it, when General may be used), General when the link asked for it, else the open event nearest to
 * now, else General, else nowhere (the input says why).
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

/**
 * Review of 2.17 (FR-389): the room a link to a General thread means — the topic of the newest message
 * of theirs written in it (a reply about an event is placed at that event), else General itself.
 */
export function focusOfDirect(topics: Iterable<Topic>, focus: ChatRoom | null): ChatRoom | null {
  if (!focus?.startsWith("dm:")) return focus;
  let best: { room: ChatRoom; at: number } | null = null;
  for (const x of topics) for (const m of x.messages) if (m.room === focus && !m.mine && (!best || m.sentAt > best.at)) best = { room: x.room, at: m.sentAt };
  return best?.room ?? focus;
}

/** Review of 2.19: the newest message of theirs written in a General thread (what its push or bell link is about). */
export function newestTheirsIn(topics: Iterable<Topic>, dm: ChatRoom): string | null {
  let best: ConversationMessage | null = null;
  for (const x of topics) for (const m of x.messages) if (m.room === dm && !m.mine && (!best || m.sentAt > best.sentAt)) best = m;
  return best?.id ?? null;
}

/** One row of the chat, in time order. */
export type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "start"; key: string; at: number; topic: Topic; series: boolean }
  | { kind: "msg"; key: string; at: number; m: ConversationMessage; topic: Topic };

function matches(q: string, ...texts: (string | null | undefined)[]): boolean {
  return texts.some((s) => !!s && s.toLocaleLowerCase().includes(q));
}

/**
 * 2.19 (FR-410, V146): the chat as rows — every loaded message once, in time order; a label where an
 * event started (its start not after `now`, not cancelled; none while searching); a series (one
 * seriesId: its appointments and their rides) labelled once, at its earliest started appointment
 * (else its earliest started ride); and a day divider before the first row of each day. A label and a
 * message at the same moment: the label first.
 */
export function buildTimeline(topics: Iterable<Topic>, now: number, q = ""): Row[] {
  const all = [...topics];
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const x of all)
    for (const m of x.messages)
      if (!seen.has(m.id) && (!q || matches(q, m.text))) {
        seen.add(m.id);
        rows.push({ kind: "msg", key: `m${m.id}`, at: m.sentAt, m, topic: x });
      }
  if (!q) {
    const mains = new Map<string, Topic>();
    const rank = (x: Topic) => [x.kind === "appointment" ? 0 : 1, x.startsAt ?? 0];
    for (const x of all) {
      if (x.kind === "general" || x.startsAt === null || x.startsAt > now || x.status === "cancelled") continue;
      const s = x.seriesId;
      if (!s) {
        rows.push({ kind: "start", key: `s${x.room}`, at: x.startsAt, topic: x, series: false });
        continue;
      }
      const cur = mains.get(s);
      const [a1, a2] = rank(x);
      if (!cur || a1 < rank(cur)[0] || (a1 === rank(cur)[0] && a2 < rank(cur)[1])) mains.set(s, x);
    }
    for (const x of mains.values()) rows.push({ kind: "start", key: `s${x.room}`, at: x.startsAt ?? 0, topic: x, series: true });
  }
  rows.sort((a, b) => a.at - b.at || (a.kind === "start" ? 0 : 1) - (b.kind === "start" ? 0 : 1) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const out: Row[] = [];
  let day: number | null = null;
  for (const r of rows) {
    const k = dayKey(r.at);
    if (k !== day) {
      day = k;
      out.push({ kind: "day", key: `d${k}`, at: r.at });
    }
    out.push(r);
  }
  return out;
}

/** "Childcare" / "Ride" / "General" — what a room is about, in the viewer's language. */
function topicName(t: Topic, services: { id: string; name: { en: string; pl: string } }[] | undefined, lang: string, tr: T): string {
  if (t.kind === "general") return tr("conv.general");
  if (t.kind === "ride") return tr("messages.ride");
  const e = services?.find((x) => x.id === t.title.serviceId);
  return localText(e?.name, lang) || t.title.serviceId || "";
}

function useWords() {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const services = app.deployment?.services;
  const now = store.serverNow();
  return {
    /** A label: "Childcare · 16:00–19:00", "Learning · series · 16:00–17:00", "Ride · 15:30". */
    start: (x: Topic, series: boolean) => {
      const at = x.startsAt ?? x.title.at;
      const times = x.endsAt ? rangeTimes(at, x.endsAt, locale) : timeText(at, locale);
      const name = topicName(x, services, lang, t);
      return series ? t("conv.startSeries", { name, time: times }) : t("conv.start", { name, time: times });
    },
    /** A day divider: "Today", "Yesterday", "Tue 3 Nov" (with the year when it is not this one). */
    day: (ms: number) => {
      const d = daysFrom(ms, now);
      if (d === 0) return t("when.today");
      if (d === -1) return t("conv.yesterday");
      const year = new Date(ms).getFullYear() !== new Date(now).getFullYear();
      return new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) }).format(ms);
    },
    when: (ms: number) => (sameDay(ms, now) ? timeText(ms, locale) : whenText(ms, now, locale, t)),
    time: (ms: number) => timeText(ms, locale)
  };
}

export function ConversationView({ party, focus: asked, general, onTitle }: { party: string; focus: ChatRoom | null; general: boolean; onTitle: (s: string | null) => void }) {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const top = usePanelOnTop();
  const slotArg = usePanelArg();
  const words = useWords();
  const [data, setData] = useState<Loaded | null>(null);
  /** The room the link points at — a General link: where its newest message of theirs is (decided once, on the first page). */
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
  // 2.17: never one thread fetch per room), merged in; read at once while in front.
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

  // Where the input writes, once loaded (and again when the one chosen can no longer be written).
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

  // A link to a room not on the first page: page back to it (a few pages at most).
  const seeking = useRef(0);
  useEffect(() => {
    if (!data || !focus || data.topics.has(focus) || !data.more || seeking.current >= SEEK_PAGES) return;
    seeking.current++;
    void earlier().catch(() => {});
  }, [data, focus, earlier]);

  // Where a room is in the chat: an event room at its start label, else its first message; General at
  // its last message. Review of 2.19: a General link (a push, the bell) goes to the newest message of
  // theirs written there — in one chat that is near the end, never the event's label far above.
  const marks = useRef(new Map<string, HTMLElement>());
  const anchorRef = useRef(new Map<string, string>());
  const placeOf = useCallback((room: string): HTMLElement | null => {
    if (room.startsWith("dm:")) {
      const id = newestTheirsIn(dataRef.current?.topics.values() ?? [], room as ChatRoom);
      return id ? (marks.current.get(`m${id}`) ?? null) : null;
    }
    const key = anchorRef.current.get(room);
    return key ? (marks.current.get(key) ?? null) : null;
  }, []);

  // Scroll: to the room the link named, else to the newest, once loaded.
  const scrolled = useRef(false);
  const end = useRef<HTMLLIElement>(null);
  const threadRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (!data || scrolled.current) return;
    const at = asked?.startsWith("dm:") ? asked : focus;
    const el = at ? placeOf(at) : null;
    if (at && !at.startsWith("dm:") && !el && !data.topics.has(at) && data.more && seeking.current < SEEK_PAGES) return;
    scrolled.current = true;
    if (el) el.scrollIntoView?.({ block: at?.startsWith("dm:") ? "end" : "start" });
    else end.current?.scrollIntoView?.({ block: "end" });
  }, [data, focus, asked, placeOf]);

  // Review of 2.17: a message sent, or one that came in while the reader was at the end, scrolls into
  // view — never left behind the composer. One that came in from them is announced to a screen reader.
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
    if (!shownNow || typeof IntersectionObserver === "undefined" || !end.current || !threadRef.current) return;
    // the thread is its own scroller: it is the root (a margin does not reach through a nested scroller)
    const io = new IntersectionObserver(([e]) => (nearEnd.current = e.isIntersecting), { root: threadRef.current, rootMargin: `0px 0px ${NEAR_END_PX}px 0px` });
    io.observe(end.current);
    return () => io.disconnect();
  }, [shownNow]);

  // Review of 2.17: a chat button or a link for a room this conversation holds came back here
  // (store.openChat): the input on that room, scrolled to it — once this conversation is on top again.
  const wanted = useRef<ChatRoom | null>(null);
  const showRoom = useCallback(
    (room: ChatRoom) => {
      const d = dataRef.current;
      if (!d) return;
      const want = focusOfDirect(d.topics.values(), room) ?? room;
      const ok = hasFeature(app.deployment, "direct") && d.conv.canDirect;
      const tgt = defaultTarget(orderTopics(d.topics.values()), d.conv.writable, want, false, ok, store.serverNow());
      if (tgt) {
        fixedTarget.current = true;
        setTarget(tgt);
      }
      requestAnimationFrame(() => {
        const at = room.startsWith("dm:") ? room : want;
        const el = placeOf(at);
        if (el) el.scrollIntoView?.({ block: at.startsWith("dm:") ? "end" : "start" });
        else end.current?.scrollIntoView?.({ block: "end" });
      });
    },
    [app.deployment, store, placeOf]
  );
  useEffect(
    () =>
      store.onTopicFocus((arg, room) => {
        if (arg !== slotArg) return;
        if (topRef.current) showRoom(room);
        else wanted.current = room;
      }),
    [store, slotArg, showRoom]
  );
  useEffect(() => {
    if (top && wanted.current) {
      const room = wanted.current;
      wanted.current = null;
      showRoom(room);
    }
  }, [top, showRoom]);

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
          // (the live feed may have put it in already: once only)
          const topics = new Map([...d.topics].map(([r, y]) => [r, y.messages.some((z) => z.id === m.id) ? { ...y, messages: y.messages.filter((z) => z.id !== m.id) } : y]));
          topics.set(into, { ...x, messages: [...x.messages.filter((y) => y.id !== m.id), { ...m, later: !!target.about }].sort(byTime) });
          return { ...d, topics };
        });
        // A General thread made just now: its room comes with the next page.
        if (!data.topics.has(into)) await load({ markRead: false });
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

  const ql = q.trim().toLocaleLowerCase();
  const searching = ql.length > 0;
  const rows = useMemo(() => buildTimeline(topics, store.serverNow(), ql), [topics, store, ql]);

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

  const noTarget = !target;
  const messages = rows.filter((r) => r.kind === "msg").length;
  // where each room is: its label, else its first message
  const anchor = new Map<string, string>();
  for (const r of rows) if (r.kind === "start") anchor.set(r.topic.room, r.key);
  for (const r of rows) if (r.kind === "msg" && r.topic.kind !== "general" && !anchor.has(r.topic.room)) anchor.set(r.topic.room, r.key);
  for (const r of rows) if (r.kind === "msg" && r.topic.kind === "general") anchor.set(r.topic.room, r.key); // General: its last
  anchorRef.current = anchor;
  const keep = (key: string) => (el: HTMLElement | null) => {
    if (el) marks.current.set(key, el);
    else if (marks.current.get(key)?.isConnected === false) marks.current.delete(key);
  };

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
      {searching && messages === 0 && (
        <p className="muted" data-testid="conv-no-match">
          {t("conv.noMatch")}
        </p>
      )}
      {!searching && rows.length === 0 && (
        <p className="muted" data-testid="conv-empty">
          {t("chat.empty")}
        </p>
      )}
      {/* review of 2.17: only a message of theirs that just came in is read out — not pages or labels */}
      <p className="sr-only" role="status" aria-live="polite" data-testid="conv-announce">
        {announce}
      </p>
      <ol ref={threadRef} className="chat-thread conv-thread" data-testid="conv-thread">
        {rows.map((r) =>
          r.kind === "day" ? (
            <li key={r.key} className="conv-day" data-testid="conv-day">
              <span>{words.day(r.at)}</span>
            </li>
          ) : r.kind === "start" ? (
            <StartLabel key={r.key} x={r.topic} series={r.series} text={words.start(r.topic, r.series)} mark={keep(r.key)} />
          ) : (
            <Bubble
              key={r.key}
              m={r.m}
              other={conv.other.nickname}
              open={r.topic.open || r.m.room.startsWith("dm:")}
              time={words.time}
              onReact={react}
              mark={keep(r.key)}
              room={r.topic.room}
            />
          )
        )}
        <li ref={end} className="chat-end" aria-hidden="true" />
      </ol>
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
            data-target={target ? `${target.room}|${target.about ?? ""}` : ""}
          />
          <button type="submit" className="btn btn-primary" disabled={noTarget || busy || !text.trim()} data-testid="chat-send">
            {t("chat.send")}
          </button>
        </div>
      </form>
    </div>
  );
}

/** 2.19 (FR-410): where an event starts — "Childcare · 16:00–19:00"; a tap opens the appointment or the ride. */
function StartLabel({ x, series, text, mark }: { x: Topic; series: boolean; text: string; mark: (el: HTMLElement | null) => void }) {
  const { t } = useI18n();
  const store = useStore();
  const open = x.appointmentId ? () => store.openPanel("appointment", x.appointmentId) : x.rideId ? () => store.openPanel("ride", x.rideId) : null;
  return (
    <li ref={mark} className="conv-start" data-testid="conv-start" data-room={x.room} data-series={series ? "1" : undefined}>
      <button
        type="button"
        className="conv-start-btn"
        onClick={open ?? undefined}
        disabled={!open}
        aria-label={open ? `${text} — ${t(x.appointmentId ? "conv.openAppt" : "conv.openRide")}` : undefined}
      >
        <Icon name={x.kind === "ride" ? "car" : "calendar"} className="ico-inline" />
        <span>{text}</span>
      </button>
    </li>
  );
}

function Bubble({
  m,
  other,
  open,
  time,
  onReact,
  mark,
  room
}: {
  m: ConversationMessage;
  other: string;
  open: boolean;
  time: (ms: number) => string;
  onReact: (m: ChatMessage, e: string | null) => Promise<unknown>;
  mark: (el: HTMLElement | null) => void;
  room: string;
}) {
  const { t } = useI18n();
  return (
    <li ref={mark} className={`chat-msg ${m.mine ? "mine" : "theirs"}`} data-testid={m.mine ? "chat-msg-mine" : "chat-msg-theirs"} data-room={room}>
      <span className="sr-only">{m.mine ? t("chat.you") : other}: </span>
      <span className="chat-bubble">{m.text}</span>
      <span className="chat-meta muted">
        {time(m.sentAt)}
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

/**
 * The words of an event ("Siosia accepted", "Moved to Wed 4 Nov, 16:00", "Settled 16 Nov") — kept for
 * the places that still say what happened to an appointment (2.19: not the conversation any more).
 */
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
