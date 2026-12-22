// 2.25 (FR-420–422, V157): another pickup time by agreement. The box inside a ride's card (ask, wait,
// answer), the slider sheet, and the card that reaches the other side on every screen.
// 2.26: the passenger is told when a time makes them late for the appointment (FR-423), an ask lapses
// at its own deadline (FR-425), and several asks queue on the card (FR-426).

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { lateForStart, timeBounds } from "../core/rideTime";
import { hasFeature, ServerError, type AttachedRide, type RideTimeAsk, type RideView, type Role, type RideStatus } from "../core/types";
import { errorMessage, useI18n } from "../i18n";
import { chime, readPref, writePref } from "../services/device";
import { useShownOffer } from "../state/driverRuntime";
import { useApp, useStore } from "../state/store";
import { timeText } from "./when";

const MIN = 60_000;
/** 2.26: how long a card that replaced another ignores taps. */
const CARD_SETTLE_MS = 500;
/** The slider's reach around an expected arrival (a ride ordered for now). */
const STEP = 15;

/** What the box needs of a ride, whichever view it came from. */
export interface TimeRide {
  id: string;
  status: RideStatus;
  role: Role;
  scheduledFor: number | null;
  ask: RideTimeAsk | null;
  /** The other side's nickname; null = a booking nobody took. */
  other: string | null;
  /** 2.26 (FR-423): the start of the appointment this ride goes to — the passenger's only, never a driver's. */
  startsAt?: number | null;
  estMin?: number;
}

/** When an ask lapses unanswered (FR-425); an older backend names no deadline: at the asked time. */
const askEnd = (a: RideTimeAsk): number => a.until ?? a.to;

/** Minutes after the appointment's start at which a pickup at `at` arrives; 0 = in time, or nothing to say. */
function lateMinutes(ride: TimeRide, at: number): number {
  return ride.role === "rider" && ride.startsAt != null && ride.estMin != null ? lateForStart(ride.startsAt, ride.estMin, at) : 0;
}

export function timeRideOf(r: RideView): TimeRide {
  return {
    id: r.id,
    status: r.status,
    role: r.role,
    scheduledFor: r.scheduledFor ?? null,
    ask: r.timeAsk ?? null,
    other: r.role === "driver" ? r.rider.nickname : (r.driver?.nickname ?? null),
    startsAt: r.role === "rider" ? (r.apptStartsAt ?? null) : null,
    estMin: r.estMin
  };
}

/** The passenger's ride on an appointment (C3); only the ride there of a confirmed one can make them late. */
export function timeRideOfAttached(r: AttachedRide, appt?: { status: string; startsAt: number }): TimeRide {
  return {
    id: r.rideId,
    status: "scheduled",
    role: "rider",
    scheduledFor: r.scheduledFor,
    ask: r.timeAsk ?? null,
    other: r.driver?.nickname ?? null,
    startsAt: r.leg === "there" && appt?.status === "accepted" ? appt.startsAt : null,
    estMin: r.estMin
  };
}

// ---------- what the card and the boxes share ----------

interface Shared {
  uid: string | null;
  hidden: string[];
  /** The ask the global card shows now: the ride's own box then offers no second Accept. */
  shown: string | null;
  notice: string | null;
}
let shared: Shared = { uid: null, hidden: [], shown: null, notice: null };
const listeners = new Set<() => void>();
const withdrawn = new Set<string>();
function share(patch: Partial<Shared>): void {
  shared = { ...shared, ...patch };
  listeners.forEach((l) => l());
}
function useShared(): Shared {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => shared
  );
}

/** The server's clock, ticking while `on`. */
function useNow(on: boolean): number {
  const store = useStore();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
  return store.serverNow();
}

type Answer = "accept" | "decline" | "withdraw";

/** Busy guard (a double tap sends once), the words for a refusal, and a refresh after every action. */
function useTimeAction(ride: TimeRide | null, onChanged?: () => void) {
  const { t } = useI18n();
  const store = useStore();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const words = (e: unknown): string => {
    if (!(e instanceof ServerError)) return errorMessage(t, e);
    if (e.code === "bad_time") return t("rtime.gone");
    if (e.code === "overlap") return t("rtime.clash"); // whose it is stays unsaid: either side's, whoever acts
    if (e.code === "changed" || e.code === "illegal_transition" || e.code === "not_found") return t("rtime.changed");
    return errorMessage(t, e);
  };
  const act = async (fn: () => Promise<unknown>): Promise<unknown> => {
    if (lock.current) return undefined; // a second tap: nothing to do or close
    lock.current = true;
    setBusy(true);
    setError(null);
    let failed: unknown = null;
    try {
      await fn();
    } catch (e) {
      failed = e;
      setError(words(e));
    }
    onChanged?.();
    await store.refresh().catch(() => {});
    lock.current = false;
    setBusy(false);
    return failed;
  };
  const answer = async (askId: string, how: Answer) => {
    if (!ride) return;
    if (how === "withdraw") withdrawn.add(askId);
    const failed = await act(() => store.api.answerRideTime(ride.id, askId, how));
    // the ask (and with it this place) is gone: the word is said by the app
    if (failed instanceof ServerError && (failed.code === "changed" || failed.code === "illegal_transition" || failed.code === "not_found"))
      share({ notice: t("rtime.changed") });
  };
  return { busy, error, setError, act, answer };
}

/** "14:30 → 14:45", or the new time alone for a ride that had no agreed time. */
function AskTimes({ ask }: { ask: RideTimeAsk }) {
  const { t, locale } = useI18n();
  return (
    <p className="time-change" data-testid="ride-time-times">
      {ask.from === null ? t("rtime.newTime", { time: timeText(ask.to, locale) }) : `${timeText(ask.from, locale)} → ${timeText(ask.to, locale)}`}
    </p>
  );
}

/** "You'd arrive about {n} min after the start." */
function LateLine({ n }: { n: number }) {
  const { t } = useI18n();
  return (
    <p className="late-warn" data-testid="ride-time-late">
      {t("rtime.late", { n })}
    </p>
  );
}

/** The sheet's line changes with every step; a reader hears it once the slider rests. */
function LateAnnounce({ n }: { n: number }) {
  const { t } = useI18n();
  const [said, setSaid] = useState(0);
  useEffect(() => {
    const id = setTimeout(() => setSaid(n), 700);
    return () => clearTimeout(id);
  }, [n]);
  return (
    <p className="sr-only" role="status" data-testid="ride-time-late-said">
      {said > 0 && said === n ? t("rtime.late", { n: said }) : ""}
    </p>
  );
}

// ---------- the box in a ride's card ----------

export function RideTimeBox({ ride, eta, title, onChanged }: { ride: TimeRide; eta?: number | null; title?: string; onChanged?: () => void }) {
  const { t, locale } = useI18n();
  const app = useApp();
  const { shown } = useShared();
  const on = hasFeature(app.deployment, "rideTime");
  const now = useNow(on && !!ride.ask);
  const { busy, error, setError, answer } = useTimeAction(ride, onChanged);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (!on || (ride.status !== "scheduled" && ride.status !== "accepted" && ride.status !== "arrived")) return null;
  const ask = ride.ask && askEnd(ride.ask) > now ? ride.ask : null;
  // FR-425: how long it waits, said when that is within the next hour.
  const until = ask?.until != null && ask.until - now <= 60 * MIN ? ask.until : null;
  const late = ask && !ask.mine ? lateMinutes(ride, ask.to) : 0;
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => opener.current?.focus());
  };
  const openSheet = () => {
    setError(null);
    setOpen(true);
  };
  return (
    <div className="ride-time" data-testid="ride-time">
      {title && <p className="muted small">{title}</p>}
      {!ask && (
        <button ref={opener} type="button" className="btn btn-secondary btn-block" onClick={openSheet} data-testid="ride-time-change">
          {t("rtime.change")}
        </button>
      )}
      {ask?.mine && (
        <div className="ride-time-row">
          <p className="hint grow" role="status" data-testid="ride-time-waiting">
            {until === null
              ? t("rtime.waiting", { time: timeText(ask.to, locale), name: ride.other ?? "" })
              : t("rtime.waitingUntil", { time: timeText(ask.to, locale), name: ride.other ?? "", until: timeText(until, locale) })}
          </p>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void answer(ask.id, "withdraw")} data-testid="ride-time-withdraw">
            {t("rtime.takeBack")}
          </button>
        </div>
      )}
      {ask && !ask.mine && (
        <div className="stack">
          <p data-testid="ride-time-asked">{t("rtime.asks", { name: ride.other ?? "" })}</p>
          <AskTimes ask={ask} />
          {late > 0 && <LateLine n={late} />}
          {shown !== ask.id && (
            <div className="row">
              <button type="button" className="btn btn-secondary grow" disabled={busy} onClick={() => void answer(ask.id, "decline")} data-testid="ride-time-decline">
                {t("rtime.decline")}
              </button>
              <button type="button" className="btn btn-primary grow" disabled={busy} onClick={() => void answer(ask.id, "accept")} data-testid="ride-time-accept">
                {t("rtime.accept")}
              </button>
            </div>
          )}
          <button ref={opener} type="button" className="btn btn-link btn-block" disabled={busy} onClick={openSheet} data-testid="ride-time-counter">
            {t("rtime.counter")}
          </button>
        </div>
      )}
      {error && !open && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {open && <TimeSheet ride={ride} eta={eta} onClose={close} onChanged={onChanged} />}
    </div>
  );
}

// ---------- the slider ----------

/** The slider's base and reach, in minutes around it; frozen while the sheet is open. */
function reach(ride: TimeRide, eta: number | null | undefined, now: number) {
  const { min, max } = timeBounds({ status: ride.status, scheduledFor: ride.scheduledFor, role: ride.role }, now);
  const from = ride.scheduledFor;
  const base = from ?? Math.min(max, Math.ceil((now + (eta ?? 0) * MIN) / MIN) * MIN);
  let lo = Math.ceil((min - base) / MIN);
  let hi = Math.floor((max - base) / MIN);
  if (from === null) {
    lo = Math.max(ride.role === "rider" ? 1 : -STEP, lo);
    hi = Math.min(STEP, hi);
  }
  // A ride for now and no position at all: nothing is expected, the times are just times.
  return { from, base, lo, hi, noEta: from === null && eta == null };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

function TimeSheet({ ride, eta, onClose, onChanged }: { ride: TimeRide; eta?: number | null; onClose: () => void; onChanged?: () => void }) {
  const { t, locale } = useI18n();
  const store = useStore();
  const { busy, error, setError, act } = useTimeAction(ride, onChanged);
  const [range, setRange] = useState(() => reach(ride, eta, store.serverNow()));
  const [value, setValue] = useState(() => clamp(5, range.lo, range.hi));
  const recompute = () => {
    const next = reach(ride, eta, store.serverNow());
    setRange(next);
    setValue((v) => clamp(v, next.lo, next.hi));
  };
  // The ride's time changed under the sheet: count from the new one, and say so — not for my own
  // change on its way (a booking nobody took has the new time before the sheet closes).
  const sending = useRef(false);
  if (!sending.current && range.from !== ride.scheduledFor) {
    recompute();
    setError(t("rtime.changed"));
  }
  const slider = useRef<HTMLInputElement>(null);
  useEffect(() => slider.current?.focus(), []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onClose]);
  // A request card must not wait under this sheet.
  const offer = useShownOffer()?.id;
  useEffect(() => {
    if (offer) onClose();
  }, [offer, onClose]);

  const possible = range.lo <= range.hi;
  const to = Math.floor((range.base + value * MIN) / MIN) * MIN;
  const words = (n: number) => (n > 0 ? t("rtime.later", { n }) : n < 0 ? t("rtime.earlier", { n: -n }) : t("rtime.same"));
  const at = (n: number) => timeText(range.base + n * MIN, locale);
  const { noEta } = range;
  const late = possible ? lateMinutes(ride, to) : 0;

  const send = async () => {
    const fresh = timeBounds({ status: ride.status, scheduledFor: ride.scheduledFor, role: ride.role }, store.serverNow());
    if (to < fresh.min || to > fresh.max) {
      setError(t("rtime.gone"));
      recompute();
      return;
    }
    sending.current = true;
    const failed = await act(() => store.api.askRideTime(ride.id, to));
    if (failed === undefined) return;
    if (failed === null) return onClose();
    sending.current = false;
    if (failed instanceof ServerError && failed.code === "bad_time") recompute();
  };

  return createPortal(
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div className="modal stack" role="dialog" aria-modal="true" aria-label={t("rtime.change")} onClick={(e) => e.stopPropagation()} data-testid="ride-time-sheet">
        <h3>{t("rtime.change")}</h3>
        {range.from === null && !noEta && <p className="muted">{t("rtime.expected", { time: timeText(range.base, locale) })}</p>}
        {possible ? (
          <>
            <p className="time-change" data-testid="ride-time-live">
              {noEta ? (
                t("rtime.newTime", { time: timeText(to, locale) })
              ) : (
                <>
                  {timeText(range.base, locale)} → {timeText(to, locale)} · <span className="nowrap">{words(value)}</span>
                </>
              )}
            </p>
            {late > 0 && <LateLine n={late} />}
            <LateAnnounce n={late} />
            <input
              ref={slider}
              type="range"
              className="time-range"
              min={range.lo}
              max={range.hi}
              step={1}
              value={value}
              aria-label={t("rtime.slider")}
              aria-valuetext={noEta ? timeText(to, locale) : `${timeText(to, locale)}, ${words(value)}`}
              onChange={(e) => {
                setError(null);
                setValue(Number(e.target.value));
              }}
              data-testid="ride-time-slider"
            />
            <div className="time-ends muted small" data-testid="ride-time-ends">
              <span>
                {at(range.lo)}
                {!noEta && (
                  <>
                    <br />
                    {words(range.lo)}
                  </>
                )}
              </span>
              <span>
                {at(range.hi)}
                {!noEta && (
                  <>
                    <br />
                    {words(range.hi)}
                  </>
                )}
              </span>
            </div>
          </>
        ) : (
          <p className="hint">{t("rtime.gone")}</p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary grow"
            disabled={busy || !possible || (value === 0 && !noEta)}
            onClick={() => void send()}
            data-testid="ride-time-send"
          >
            {ride.other ? t("rtime.send", { name: ride.other }) : t("rtime.apply")}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

// ---------- the card on every screen, and the answer for the asker ----------

export function RideTimeAskCard() {
  const app = useApp();
  return hasFeature(app.deployment, "rideTime") ? <AskLayer /> : null;
}

function AskLayer() {
  const { t } = useI18n();
  const app = useApp();
  const { uid, hidden, notice } = useShared();
  // FR-426: every ask waiting for me, oldest first (an older backend names only the oldest one).
  const asks = (app.my?.timeAsks ?? [app.my?.timeAsk]).filter((v): v is RideView => !!v?.timeAsk && !v.timeAsk.mine);
  const now = useNow(asks.length > 0);
  const waiting = uid === app.uid ? asks.filter((v) => askEnd(v.timeAsk!) > now && !hidden.includes(v.timeAsk!.id)) : [];
  const view = waiting[0] ?? null;
  const ride = view ? timeRideOf(view) : null;
  const ask = ride?.ask ?? null;
  const late = ride && ask ? lateMinutes(ride, ask.to) : 0;
  const { busy, error, setError, answer } = useTimeAction(ride);
  const id = ask?.id ?? null;

  useEffect(() => {
    share({ uid: app.uid, hidden: readPref<string[]>(`hiddenTimeAsks.${app.uid}`, []), notice: null });
    return () => share({ uid: null, hidden: [], shown: null, notice: null });
  }, [app.uid]);
  const chimed = useRef(new Set<string>());
  // The next card takes the place of the last one, under the same finger: a tap right then was not meant for it.
  const moved = useRef<{ id: string | null; at: number }>({ id: null, at: -Infinity });
  const settled = () => performance.now() - moved.current.at >= CARD_SETTLE_MS;
  /** The ask the last answer was about: its error is not said on the next card. */
  const answered = useRef<string | null>(null);
  useEffect(() => {
    if (moved.current.id && id && moved.current.id !== id) moved.current.at = performance.now();
    moved.current.id = id;
    share({ shown: id });
    setError(null);
    if (id && !chimed.current.has(id)) {
      chimed.current.add(id);
      chime();
    }
  }, [id, setError]);

  useAnswerToast();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => share({ notice: null }), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const reply = (how: "accept" | "decline") => {
    if (!ask || !settled()) return;
    answered.current = ask.id;
    void answer(ask.id, how);
  };
  const hide = () => {
    if (!ask || !settled()) return;
    const next = [...hidden, ask.id].slice(-20);
    writePref(`hiddenTimeAsks.${app.uid}`, next);
    share({ hidden: next, shown: null });
  };

  return createPortal(
    <>
      {view && ride && ask && (
        <div key={ask.id} className="ride-time-card" role="alertdialog" aria-label={t("rtime.asks", { name: ride.other ?? "" })} data-testid="ride-time-card">
          <div className="ride-time-row">
            <p className="grow" role="status">
              <strong>{t("rtime.asks", { name: ride.other ?? "" })}</strong>
            </p>
            <button type="button" className="icon-btn" aria-label={t("rtime.hide")} title={t("rtime.hide")} onClick={hide} data-testid="ride-time-hide">
              <span aria-hidden="true">×</span>
            </button>
          </div>
          <AskTimes ask={ask} />
          {late > 0 && <LateLine n={late} />}
          <p className="muted small">{view.pickup.label}</p>
          {error && answered.current === ask.id && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="row">
            <button type="button" className="btn btn-secondary grow" disabled={busy} onClick={() => reply("decline")} data-testid="ride-time-card-decline">
              {t("rtime.decline")}
            </button>
            <button type="button" className="btn btn-primary grow" disabled={busy} onClick={() => reply("accept")} data-testid="ride-time-card-accept">
              {t("rtime.accept")}
            </button>
          </div>
          {waiting.length > 1 && (
            <p className="muted small" data-testid="ride-time-more">
              {t("rtime.more", { n: waiting.length - 1 })}
            </p>
          )}
        </div>
      )}
      {notice && (
        <div className="toast toast-wide" role="status" data-testid="ride-time-toast" onClick={() => share({ notice: null })}>
          {notice}
        </div>
      )}
    </>,
    document.body
  );
}

/**
 * My ask on the active ride was answered: said in the app (a backend with no in-app push; the demo's
 * push toast already says it). Not after my own Take back, a counter-proposal, or when the ride moved
 * on, ended or changed driver.
 */
function useAnswerToast(): void {
  const { t, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const r = app.my?.ride ?? null;
  const before = useRef<RideView | null>(null);
  useEffect(() => {
    const prev = before.current;
    before.current = r;
    const ask = prev?.timeAsk;
    if (store.api.onPush || !prev || !ask?.mine || !r || r.id !== prev.id) return;
    if ((r.status !== "accepted" && r.status !== "arrived") || r.driver?.nickname !== prev.driver?.nickname) return;
    if (r.timeAsk || withdrawn.has(ask.id)) return;
    const at = r.scheduledFor ?? null;
    const name = r.role === "driver" ? r.rider.nickname : (r.driver?.nickname ?? "");
    if (at === ask.to) share({ notice: t("rtime.accepted", { name, time: timeText(ask.to, locale) }) });
    else if (at === ask.from) share({ notice: at === null ? t("rtime.staysNow") : t("rtime.stays", { time: timeText(at, locale) }) });
  }, [r, store, t, locale]);
}
