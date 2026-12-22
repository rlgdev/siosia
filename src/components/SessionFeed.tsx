// 2.5 session updates (FR-230–233): the feed of one appointment — what the person with the kids
// tells the parent (and the parent's notes), each about everyone or one kid, with a photo or
// not — as a section of C3 with its composer, and read-only under a done appointment in H1. The
// feed in front stamps the viewer's presence (on open and every 20 s), so the backend sends no
// notification for what they are looking at (V55). Heading home (FR-240–242): the client's button
// on C3 opens a sheet that works out the driving time from the phone's location (or a searched
// address) to the place and sends only the minutes; both parties then see the notice.
// 2.24 (FR-418, V155): for a running childcare the sheet says, before Send, when it will end and
// where the ride home moves to (the minutes may always be picked by hand).
// 2.12.3 (FR-330, FR-333): a reaction row under every update (who may post may react, while the feed
// is open; read-only in H1), and Save photo on the full-size photo — the share sheet on iPhone
// ("Save Image" → Photos), a download elsewhere (Android's gallery lists it).

import { useCallback, useEffect, useRef, useState } from "react";
import { comingEndLength, isChildcare, RIDE_HOME_AFTER_MIN } from "../core/comingEnd";
import type { AppointmentView, Place, SessionFeed, SessionUpdate } from "../core/types";
import { ServerError } from "../core/types";
import { useI18n } from "../i18n";
import type { Translate } from "../i18n";
import { isIOS, photoFile, photoName, saveFile } from "../services/device";
import { geo, useGeo } from "../services/geolocation";
import { getRoute } from "../services/routing";
import { useListsKey, usePanelOnTop, useStore } from "../state/store";
import { localText } from "../screens/Catalog";
import { otherName, otherOf } from "./apptWords";
import { Icon } from "./Icon";
import { InfoTip } from "./InfoTip";
import { resizeToJpeg } from "./photo";
import { PlaceInput } from "./PlaceInput";
import { Avatar, Initial } from "./ProfileIcon";
import { Reactions } from "./Reactions";
import { Confirm, useBusy } from "./ui";
import { sameDay, timeText, whenText } from "./when";

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
/** While the feed is in front, updates(id, true) goes out this often: it keeps the presence fresh (V55). */
export const FEED_HEARTBEAT_MS = 20_000;
/** The client may say they are heading home from 30 min before the start until 2 h after the end (V56). */
const COMING_BEFORE_MS = 30 * 60_000;
const COMING_AFTER_MS = 2 * 3600_000;
/** Without a place or a location: the minutes the client picks themselves (FR-240). */
const PICK_MINUTES = [5, 10, 15, 20, 30, 45, 60, 90] as const;
/** A fix older than this is not "where you are" any more. */
const FIX_MAX_AGE_MS = 2 * 60_000;
/** How long the sheet waits for the phone's location before it offers the search and the picker. */
const FIX_WAIT_MS = 6000;

export const updateCountText = (n: number, t: Translate): string => (n === 1 ? t("feed.countOne") : t("feed.count", { n }));

/** The preview of a picked photo (a data URL: no object URLs to revoke, and it works everywhere). */
const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

/**
 * "{name} is on the way home · about 25 min (17:40)" for the provider — the minutes still to go —
 * and "You told {name} at 17:15: about 30 min." for the client — the minutes they sent (FR-241).
 */
export function comingText(a: AppointmentView, now: number, locale: string, t: Translate): string | null {
  if (!a.coming) return null;
  const left = Math.max(0, Math.round((a.coming.etaAt - now) / 60_000));
  const told = Math.max(0, Math.round((a.coming.etaAt - a.coming.at) / 60_000));
  // 2.20 (FR-413): the one who sent it reads what they told; everyone else (the provider, the families,
  // the client when a family member sent it) who is coming and how soon. A database before 2.20: the client sent it.
  const mine = a.coming.mine ?? a.role === "client";
  return mine
    ? t("coming.sent", { name: otherName(a, t), time: timeText(a.coming.at, locale), n: told })
    : t("coming.line", { name: a.coming.by || a.client.nickname, n: left, time: timeText(a.coming.etaAt, locale) });
}

/** The notice on C3 (both parties, FR-241). */
export function ComingLine({ a }: { a: AppointmentView }) {
  const { t, locale } = useI18n();
  const store = useStore();
  const text = comingText(a, store.serverNow(), locale, t);
  if (!text) return null;
  return (
    <p className="row coming-line" data-testid="coming-line">
      <Icon name="car" className="ico-inline" /> <span>{text}</span>
    </p>
  );
}

const append = (f: SessionFeed | null, u: SessionUpdate): SessionFeed | null => (f && !f.items.some((x) => x.id === u.id) ? { ...f, items: [...f.items, u] } : f);

/** The Session section of C3 (FR-231): the feed, live, with the composer while posting is allowed. */
export function SessionFeedSection({ a }: { a: AppointmentView }) {
  const { t } = useI18n();
  const store = useStore();
  const [feed, setFeed] = useState<SessionFeed | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    async (seen: boolean) => {
      try {
        setFeed(await store.api.updates(a.id, seen));
        setFailed(false);
      } catch {
        setFailed(true);
      }
    },
    [store, a.id]
  );
  // Reloads on a change of my state (an update landed on the other side); in front = seen.
  // Review of 2.17 (APT-14, V55): C3 kept mounted under another panel is not in front — no presence
  // stamped on its feed (that would hold back the session_update pushes), no heartbeat; back on top: seen.
  const top = usePanelOnTop();
  const topRef = useRef(top);
  topRef.current = top;
  const shown = useCallback(() => visible() && topRef.current, []);
  const listsKey = useListsKey();
  useEffect(() => {
    void load(shown());
  }, [load, listsKey, shown]);
  const wasTop = useRef(top);
  useEffect(() => {
    if (top && !wasTop.current && visible()) void load(true);
    wasTop.current = top;
  }, [top, load]);
  useEffect(() => {
    const id = setInterval(() => {
      if (topRef.current) void load(visible());
    }, FEED_HEARTBEAT_MS);
    const seen = () => {
      if (shown()) void load(true);
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [load, shown]);

  const remove = async (u: SessionUpdate) => {
    await store.api.deleteUpdate(u.id);
    setFeed((f) => (f ? { ...f, items: f.items.filter((x) => x.id !== u.id) } : f));
    store.requestRefresh(0);
  };
  // 2.12.3: the update comes back with its reactions; it replaces the one shown.
  const react = async (u: SessionUpdate, emoji: string | null) => {
    const x = await store.api.reactUpdate(u.id, emoji);
    setFeed((f) => (f ? { ...f, items: f.items.map((y) => (y.id === x.id ? x : y)) } : f));
  };
  // Save photo's fresh links (FR-333): the feed again.
  const refresh = useCallback(() => void load(shown()), [load, shown]);
  // Who may post may react (FR-330): the two parties and the client's family.
  const canWrite = a.role !== "family" || a.family?.side === "client";

  return (
    <section className="card stack feed" data-testid="feed">
      <div className="row">
        <strong>{t("feed.title")}</strong>
        <InfoTip text={t("feed.hint")} testId="feed-hint" />
      </div>
      {failed && !feed ? (
        <div className="row spread">
          <p className="form-error">{t("feed.error")}</p>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void load(visible())}>
            {t("common.retry")}
          </button>
        </div>
      ) : !feed ? (
        <p className="muted">{t("common.loading")}</p>
      ) : (
        <>
          <UpdateList items={feed.items} onDelete={feed.open ? remove : undefined} onReact={feed.open && canWrite ? react : undefined} onRefresh={refresh} />
          {feed.open && canWrite ? (
            <Composer
              a={a}
              onPosted={(u) => {
                setFeed((f) => append(f, u));
                store.requestRefresh(0);
              }}
            />
          ) : (
            <p className="muted small" data-testid="feed-closed">
              {t("feed.closed")}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/**
 * The updates, oldest first; a photo opens full size, where it can be saved; the author may delete
 * their own; 2.12.3: reactions under each (to set while `onReact` is given, else shown only).
 */
export function UpdateList({
  items,
  onDelete,
  onReact,
  onRefresh
}: {
  items: SessionUpdate[];
  onDelete?: (u: SessionUpdate) => Promise<void>;
  onReact?: (u: SessionUpdate, emoji: string | null) => Promise<void>;
  /** Fetches the feed again (its photos signed afresh) — Save photo asks for it when a link has expired. */
  onRefresh?: () => void;
}) {
  const { t, locale } = useI18n();
  const store = useStore();
  // The photo shown full size, by id: a reload hands it its freshly signed link.
  const [openId, setOpen] = useState<string | null>(null);
  const open = openId === null ? null : (items.find((x) => x.id === openId) ?? null);
  const [toDelete, setToDelete] = useState<SessionUpdate | null>(null);
  const [busy, run, error] = useBusy();
  const now = store.serverNow();
  // The full-size photo closes on Escape, like the app's dialogs.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  const when = (ms: number) => (sameDay(ms, now) ? timeText(ms, locale) : whenText(ms, now, locale, t));
  if (items.length === 0)
    return (
      <p className="muted small" data-testid="feed-empty">
        {t("feed.empty")}
      </p>
    );
  return (
    <>
      <ol className="feed-list" data-testid="feed-list">
        {items.map((u) => (
          <li key={u.id} className="feed-item" data-testid={u.mine ? "feed-item-mine" : "feed-item-theirs"}>
            <Avatar photo={u.author.photo} icon={u.author.icon} paint={u.author.paint} fallback={<Initial name={u.author.nickname} />} />
            <div className="feed-body">
              <span className="feed-meta muted">
                <strong data-testid="feed-author">{u.mine ? t("feed.you") : u.author.nickname}</strong> · {when(u.createdAt)}
                {u.kid && (
                  <>
                    {" "}
                    <span className="chip chip-info" data-testid="feed-kid">
                      {u.kid.name}
                    </span>
                  </>
                )}
              </span>
              {u.text && (
                <p className="feed-text" data-testid="feed-text">
                  {u.text}
                </p>
              )}
              {u.photo && (
                <button type="button" className="feed-photo" onClick={() => setOpen(u.id)} aria-label={t("feed.viewPhoto")} data-testid="feed-photo">
                  <img src={u.photo} alt={t("feed.photoAlt", { name: u.mine ? t("feed.you") : u.author.nickname })} />
                </button>
              )}
              <div className="feed-actions">
                {/* (a database before 2.12.3 sends no reactions: nothing to show or set — V89) */}
              <Reactions reactions={u.reactions} onReact={onReact && u.reactions ? (e) => onReact(u, e) : undefined} testId="feed-react" />
                {u.mine && onDelete && (
                  <button type="button" className="btn btn-link btn-small feed-delete" disabled={busy} onClick={() => setToDelete(u)} data-testid="feed-delete">
                    {t("feed.delete")}
                  </button>
                )}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {open && open.photo && <Lightbox u={open} onClose={() => setOpen(null)} onRefresh={onRefresh} />}
      <Confirm
        open={!!toDelete && !!onDelete}
        message={t("feed.deleteConfirm")}
        confirmLabel={t("feed.delete")}
        danger
        onCancel={() => setToDelete(null)}
        onConfirm={() => {
          const u = toDelete;
          setToDelete(null);
          if (u && onDelete) void run(() => onDelete(u));
        }}
      />
    </>
  );
}

/** How long Save photo waits for the feed's fresh links before it offers Try again. */
const REFRESH_WAIT_MS = 2500;

/**
 * The photo full size (FR-231) with Save photo (FR-333). The file is fetched as the photo opens, so
 * the tap on Save hands it to the share sheet at once (iPhone allows that only right after a tap).
 */
function Lightbox({ u, onClose, onRefresh }: { u: SessionUpdate; onClose: () => void; onRefresh?: () => void }) {
  const { t } = useI18n();
  const [file, setFile] = useState<File | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "saved" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  // A link signed over an hour ago no longer opens: the first failure asks the feed for fresh links
  // (the new link starts the fetch again); a failure after that offers Try again.
  const refreshed = useRef(false);
  useEffect(() => {
    let live = true;
    setFile(null);
    setState("loading");
    photoFile(u.photo!, photoName(u.createdAt)).then(
      (f) => {
        if (!live) return;
        setFile(f);
        setState("ready");
      },
      () => {
        if (!live) return;
        if (onRefresh && !refreshed.current) {
          refreshed.current = true;
          onRefresh();
          // A new link restarts this effect (and ends this one); the same link again: give up.
          setTimeout(() => {
            if (live) setState("failed");
          }, REFRESH_WAIT_MS);
          return;
        }
        setState("failed");
      }
    );
    return () => {
      live = false;
    };
  }, [u.photo, u.createdAt, attempt, onRefresh]);
  const save = () => {
    if (state === "failed") {
      refreshed.current = false;
      setAttempt((n) => n + 1);
      return;
    }
    if (!file) return;
    void saveFile(file).then((r) => {
      if (r !== "cancelled") setState("saved");
    });
  };
  return (
    <div className="feed-lightbox" role="dialog" aria-modal="true" aria-label={t("feed.viewPhoto")} onClick={onClose} data-testid="feed-lightbox">
      <img src={u.photo!} alt={t("feed.photoAlt", { name: u.mine ? t("feed.you") : u.author.nickname })} />
      <div className="row feed-lightbox-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!file && state !== "failed"}
          onClick={(e) => {
            e.stopPropagation();
            save();
          }}
          data-testid="feed-lightbox-save"
        >
          <Icon name="download" className="ico-inline" /> {state === "failed" ? t("common.retry") : t("feed.savePhoto")}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          autoFocus
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          data-testid="feed-lightbox-close"
        >
          {t("feed.closePhoto")}
        </button>
      </div>
      <p className="feed-lightbox-note" aria-live="polite" data-testid="feed-lightbox-note">
        {state === "saved" ? t("feed.saved") : state === "failed" ? t("feed.saveFailed") : isIOS() ? t("feed.saveHintIos") : ""}
      </p>
    </div>
  );
}

/** A text and/or a photo, about everyone or one attached kid (FR-230). */
function Composer({ a, onPosted }: { a: AppointmentView; onPosted: (u: SessionUpdate) => void }) {
  const { t } = useI18n();
  const store = useStore();
  const [text, setText] = useState("");
  const [kidId, setKidId] = useState<string | null>(null);
  const [jpeg, setJpeg] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [busy, run, error, setError] = useBusy();
  const kids = a.kids ?? [];

  const pick = (file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      const blob = await resizeToJpeg(file).catch(() => null);
      if (!blob) return setError(t("photo.failed"));
      setJpeg(blob);
      setPreview(await toDataUrl(blob));
    });
  };
  const clearPhoto = () => {
    setJpeg(null);
    setPreview(null);
  };
  const post = () => {
    const body = text.trim();
    if (!body && !jpeg) return;
    void run(async () => {
      try {
        const u = await store.api.postUpdate(a.id, { text: body, kidId }, jpeg);
        setText("");
        clearPhoto();
        onPosted(u);
      } catch (e) {
        if (e instanceof ServerError && e.code === "too_many") return setError(t("feed.tooMany"));
        if (e instanceof ServerError && e.code === "illegal_transition") return setError(t("feed.closed"));
        throw e;
      }
    });
  };

  return (
    <form
      className="feed-compose stack"
      onSubmit={(e) => {
        e.preventDefault();
        post();
      }}
      data-testid="feed-compose"
    >
      {kids.length > 0 && (
        <div className="feed-chips" role="group" aria-label={t("feed.about")}>
          <button type="button" className="feed-chip" aria-pressed={kidId === null} onClick={() => setKidId(null)} data-testid="feed-about-all">
            {t("feed.everyone")}
          </button>
          {kids.map((k) => (
            <button key={k.id} type="button" className="feed-chip" aria-pressed={kidId === k.id} onClick={() => setKidId(k.id)} data-testid={`feed-about-${k.id}`}>
              {k.name}
            </button>
          ))}
        </div>
      )}
      <textarea
        value={text}
        maxLength={500}
        rows={2}
        placeholder={t("feed.placeholder")}
        aria-label={t("feed.placeholder")}
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        data-testid="feed-input"
      />
      {/* No `capture`: accept="image/*" alone gives the camera-or-gallery sheet (2.3 C3/C7). */}
      <input
        ref={input}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          pick(e.target.files?.[0]);
          e.target.value = "";
        }}
        data-testid="feed-file"
      />
      <div className="row wrap">
        {preview ? (
          <>
            <img src={preview} alt="" className="feed-preview" data-testid="feed-preview" />
            <button type="button" className="btn btn-link btn-small" disabled={busy} onClick={clearPhoto} data-testid="feed-photo-remove">
              {t("feed.removePhoto")}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-secondary btn-small" disabled={busy} onClick={() => input.current?.click()} data-testid="feed-photo-pick">
            <Icon name="image" className="ico-inline" /> {t("feed.addPhoto")}
          </button>
        )}
        <button type="submit" className="btn btn-primary grow" disabled={busy || (!text.trim() && !jpeg)} data-testid="feed-send">
          {t("feed.send")}
        </button>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Under a done appointment in H1 (FR-233): fetched on expand, read-only. */
export function HistoryFeed({ a }: { a: AppointmentView }) {
  const { t } = useI18n();
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [feed, setFeed] = useState<SessionFeed | null>(null);
  const [failed, setFailed] = useState(false);
  // Fetched on every expand (2.12.3: photo links are signed for an hour; History may stay open longer).
  const load = useCallback(() => {
    store.api.updates(a.id, false).then(
      (f) => {
        setFeed(f);
        setFailed(false);
      },
      () => setFailed(true)
    ); // read-only: no presence stamp
  }, [store, a.id]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  return (
    <details className="feed-details" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} data-testid="history-feed">
      <summary data-testid="history-feed-summary">{t("feed.history", { n: a.updateCount })}</summary>
      {open && (failed && !feed ? <p className="form-error">{t("feed.error")}</p> : !feed ? <p className="muted">{t("common.loading")}</p> : <UpdateList items={feed.items} onRefresh={load} />)}
    </details>
  );
}

/** The client's "I'm heading home" (FR-240): the button, and the sheet that works out the minutes. */
export function ComingHomeBox({ a, reload, familyActs = false, comingEnd = false }: { a: AppointmentView; reload: () => void; familyActs?: boolean; comingEnd?: boolean }) {
  const { t } = useI18n();
  const store = useStore();
  const [open, setOpen] = useState(false);
  const now = store.serverNow();
  // 2.20 (FR-413): the client, or someone in the client's family once the database lets them (V89)
  const clientSide = a.role === "client" || (familyActs && a.role === "family" && a.family?.side === "client" && !a.family.both);
  const live = clientSide && (a.status === "accepted" || a.status === "done") && !!a.provider && now >= a.startsAt - COMING_BEFORE_MS && now <= a.endsAt + COMING_AFTER_MS;
  if (!live) return null;
  return open ? (
    <ComingSheet
      a={a}
      comingEnd={comingEnd}
      onDone={() => {
        setOpen(false);
        reload();
      }}
      onCancel={() => setOpen(false)}
    />
  ) : (
    <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)} data-testid="coming-open">
      <Icon name="home" className="ico-inline" /> {t("coming.button")}
    </button>
  );
}

/** 2.24 (V155): whether heading home ends this one — childcare, or an entry priced on it (the catalog's `base`). */
function useEndsByComingHome(a: AppointmentView, enabled: boolean): boolean {
  const store = useStore();
  const [base, setBase] = useState<string | null>(null);
  const ask = enabled && a.serviceId !== "childcare";
  useEffect(() => {
    if (!ask) return;
    let live = true;
    store.api.catalog().then(
      (all) => {
        if (live) setBase(all.find((x) => x.id === a.serviceId)?.base ?? null);
      },
      () => {}
    );
    return () => {
      live = false;
    };
  }, [store, a.serviceId, ask]);
  return enabled && a.status === "accepted" && isChildcare(a.serviceId, base);
}

function ComingSheet({ a, comingEnd, onDone, onCancel }: { a: AppointmentView; comingEnd: boolean; onDone: () => void; onCancel: () => void }) {
  const { t, locale, lang } = useI18n();
  const store = useStore();
  const { status, fix } = useGeo(true);
  const [from, setFrom] = useState<Place | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [computed, setComputed] = useState<{ min: number; estimate: boolean } | null>(null);
  const [waited, setWaited] = useState(false);
  const [busy, run, error] = useBusy();
  const name = otherOf(a)?.nickname ?? t("appt.anyone");

  // The phone's own location, fresh enough, unless the client searched for a place themselves.
  useEffect(() => {
    const id = setTimeout(() => setWaited(true), FIX_WAIT_MS);
    return () => clearTimeout(id);
  }, []);
  const fresh = fix && (geo.isSimulated() || Date.now() - fix.t <= FIX_MAX_AGE_MS) ? fix : null;
  const origin: Place | null = from ?? (fresh ? { lat: fresh.lat, lng: fresh.lng, label: "" } : null);
  // Recomputed when the origin moves by a ~100 m cell, not on every jitter of the fix; the last
  // estimate (and Send) stays while the next one is on its way.
  const originKey = origin ? `${origin.lat.toFixed(3)},${origin.lng.toFixed(3)}` : null;
  useEffect(() => {
    if (!origin || !a.place) return;
    let gone = false;
    void getRoute(origin, a.place).then((r) => {
      if (!gone) setComputed({ min: Math.max(0, Math.min(600, Math.ceil(r.min))), estimate: r.estimate });
    });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [originKey, a.place?.lat, a.place?.lng]);

  const minutes = picked ?? computed?.min ?? null;
  // 2.24 (V155): what Send will do to the end and the ride home (a busy provider only the server knows).
  const endsIt = useEndsByComingHome(a, comingEnd);
  const length = endsIt && minutes !== null ? comingEndLength(a, store.serverNow(), minutes) : null;
  const newEnd = length !== null && length !== a.durationMin ? a.startsAt + length * 60_000 : null;
  const rideAt = newEnd === null ? 0 : newEnd + RIDE_HOME_AFTER_MIN * 60_000;
  const movesRide =
    newEnd !== null &&
    a.rides.some((r) => r.leg === "back" && (r.status === "pending" || r.status === "confirmed") && !r.underway && r.scheduledFor !== null && r.scheduledFor > store.serverNow() && r.scheduledFor !== rideAt);
  const denied = status === "denied" || status === "unavailable";
  const noLocation = denied || (waited && !fresh);
  // The straight-line fallback (no road route) is a rough guess: said so, and the client may pick the minutes instead.
  const showFallback = !a.place || (!from && noLocation) || !!computed?.estimate;
  const send = () =>
    run(async () => {
      if (minutes === null) return;
      await store.api.comingHome(a.id, minutes);
      onDone();
    });

  return (
    <section className="card stack" data-testid="coming-sheet">
      <div className="row">
        <strong>{t("coming.title")}</strong>
        <InfoTip text={t("coming.hint", { name })} testId="coming-hint" />
      </div>
      {!a.place && <p className="muted small">{t("coming.noPlace")}</p>}
      {a.place && !from && !fresh && !noLocation && (
        <p className="muted small" data-testid="coming-locating">
          {t("coming.locating")}
        </p>
      )}
      {a.place && !from && noLocation && (
        <p className="muted small" data-testid="coming-nofix">
          {t(denied ? "coming.noFix" : "coming.stillLooking")}
        </p>
      )}
      {a.place && (!fresh || from || noLocation) && <PlaceInput label={t("coming.from")} value={from} onChange={setFrom} near={a.place} testId="coming-from" />}
      {origin && a.place && computed === null && picked === null && <p className="muted small">{t("common.loading")}</p>}
      {computed !== null && picked === null && (
        <p data-testid="coming-estimate">
          <Icon name="car" className="ico-inline" /> {t("coming.about", { n: computed.min, time: timeText(Date.now() + computed.min * 60_000, locale) })}
          {computed.estimate && ` (${t("common.estimate")})`}
        </p>
      )}
      {computed?.estimate && picked === null && (
        <p className="hint" data-testid="coming-estimate-by">
          {t("rider.estimateBy")}
        </p>
      )}
      {(showFallback || picked !== null || computed !== null) && (
        <label>
          <span>{t("coming.pick")}</span>
          <select value={picked ?? ""} onChange={(e) => setPicked(e.target.value === "" ? null : Number(e.target.value))} data-testid="coming-pick">
            <option value="">—</option>
            {PICK_MINUTES.map((m) => (
              <option key={m} value={m}>
                {t("coming.minutes", { n: m })}
              </option>
            ))}
          </select>
        </label>
      )}
      {newEnd !== null && (
        <p className="notice small" data-testid="coming-ends">
          {t(movesRide ? "coming.endsRide" : "coming.ends", {
            service: localText(a.service?.name, lang) || a.serviceId,
            time: timeText(newEnd, locale),
            ride: timeText(rideAt, locale)
          })}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="row wrap">
        <button type="button" className="btn btn-primary grow" disabled={busy || minutes === null} onClick={() => void send()} data-testid="coming-send">
          {t("coming.send", { name })}
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
    </section>
  );
}
