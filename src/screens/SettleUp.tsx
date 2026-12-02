// 2.11 on the weekly report (FR-321–325): what is still to pay between my side (my family, else me)
// and each other side — both ways (services, rides) and the net; "Ask to pay" when they owe us (once
// per 12 h); "dobry Pancio", after a confirmation, settles everything between the two sides (the
// balance drops to zero, the other side hears it). Below, the recent dobry Pancios: the side that got
// one may answer it with a comment, once.
// 2.16 (FR-365–379, feature settlePeriod): Settle up is its own panel — for each other side a ledger
// by week ("3–9 Nov · 3 items · 240", a week opens to its items); dobry Pancio opens a sheet to settle
// up to a chosen Sunday (or today — everything), showing what that covers; the recent settlements
// name their period and open to their items. The report keeps its To settle lines, which lead here,
// and one line per other side for the week shown. Without settlePeriod the 2.15 behaviour stays.

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { InfoTip } from "../components/InfoTip";
import { Icon } from "../components/Icon";
import { agoText } from "../components/Notifications";
import { Confirm, Notice, Panel, useBusy } from "../components/ui";
import { formatMoney } from "../core/fare";
import { cents } from "../core/money";
import { addDays, localDate, localMidnight, weekOf } from "../core/time";
import { hasFeature, ServerError, type DueItem, type DueLine, type SettledItem, type SettlementView, type WeeklyReport } from "../core/types";
import { useI18n } from "../i18n";
import { parseSettleArg, settleArg, useApp, useListsKey, useStore, usePanelArg } from "../state/store";
import { itemsText, periodText } from "../../supabase/functions/_shared/push-text";
import { localText } from "./Catalog";

/** One reminder per side and 12 hours (V79). */
const REMIND_MS = 12 * 3600_000;
const COMMENT_MAX = 280;
/** 2.16 (FR-366): the sheet offers at most this many Sundays, then "today — everything". */
const SHEET_SUNDAYS = 3;

// ---------- 2.16: the ledger and the period, computed from the items (FR-366, FR-367) ----------

/** One week of the ledger: its Monday, its items (oldest first), how many and the net (above 0: owed to my side). */
export interface LedgerWeek {
  week: string;
  items: DueItem[];
  count: number;
  net: number;
}

/**
 * The net of these items, to the cent: what they owe my side minus what my side owes them.
 * 2.23 (FR-416, feature ridesCleared): ride prices count 0 — dobry Pancio clears them, never nets them.
 */
export const netOf = (items: readonly { amount: number; direction: "in" | "out"; kind?: string }[], ridesCleared = false): number =>
  items.reduce((s, i) => s + (ridesCleared && i.kind === "ride" ? 0 : i.direction === "in" ? cents(i.amount) : -cents(i.amount)), 0) / 100;

/** The ledger by week, oldest week first. */
export function ledgerWeeks(items: readonly DueItem[], ridesCleared = false): LedgerWeek[] {
  const by = new Map<string, DueItem[]>();
  for (const i of items) by.set(i.week, [...(by.get(i.week) ?? []), i]);
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([week, list]) => {
      const sorted = [...list].sort((x, y) => x.at - y.at);
      return { week, items: sorted, count: sorted.length, net: netOf(sorted, ridesCleared) };
    });
}

/**
 * The sheet's choices (FR-366): the Sundays ending the weeks before this one that have unpaid items,
 * newest first, at most three — plus the default when it is another Sunday — then null ("today —
 * everything"). The default: the end of the week the user came from (when anything up to it is
 * unpaid; the week in progress: today), else the end of the last full week when anything up to it is
 * unpaid, else today (owner decision 4).
 */
export function settleOptions(items: readonly DueItem[], now: number, tz: string, fromWeek: string | null): { options: (string | null)[]; preset: string | null } {
  const current = weekOf(now, tz);
  const upTo = (day: string) => items.some((i) => i.at < localMidnight(addDays(day, 1), tz));
  const weeks = [...new Set(items.map((i) => i.week))].filter((w) => w < current).sort((a, b) => (a < b ? 1 : -1));
  const sundays = weeks.slice(0, SHEET_SUNDAYS).map((w) => addDays(w, 6));
  let preset: string | null = null;
  if (fromWeek && fromWeek >= current) preset = null;
  else if (fromWeek && upTo(addDays(fromWeek, 6))) preset = addDays(fromWeek, 6);
  else if (upTo(addDays(current, -1))) preset = addDays(current, -1);
  if (preset !== null && !sundays.includes(preset)) sundays.push(preset);
  sundays.sort((a, b) => (a < b ? 1 : -1));
  return { options: [...sundays, null], preset };
}

/** What settling up to `until` (null: everything) covers: the items, their net and count, the period. */
export function coverOf(items: readonly DueItem[], until: string | null, now: number, tz: string, ridesCleared = false) {
  const cut = until === null ? Infinity : localMidnight(addDays(until, 1), tz);
  const covered = items.filter((i) => i.at < cut);
  const from = covered.length ? localDate(Math.min(...covered.map((i) => i.at)), tz) : null;
  return { items: covered, count: covered.length, net: netOf(covered, ridesCleared), from, to: until ?? localDate(now, tz) };
}

/**
 * Review of 2.16 (FR-371): whether a line is the side a link or a week line names — by any of its
 * people (the line's party is the newest item's person, the link may name another one of that side).
 */
export const sameSide = (line: DueLine, party: string | null): boolean => !!party && (line.party === party || !!line.members?.includes(party));

/**
 * React keys for the lines, one per side and the same across reloads: its people (whichever of them
 * is the party now); from a server that does not list them, its names (numbered when twice).
 */
export function sideKeys(lines: readonly DueLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const k = l.members?.length ? `m:${l.members.join(",")}` : `w:${l.who}`;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n ? `${k}#${n}` : k;
  });
}

/**
 * Review of 2.16 (FR-368): the reminder Settle up sends — for the sheet's default period when that
 * period's net is owed to my side, else for everything (null); with what it asks for. None when
 * nothing is owed to my side overall.
 */
export function reminderOf(
  items: readonly DueItem[],
  preset: string | null,
  now: number,
  tz: string,
  ridesCleared = false
): { until: string | null; cover: ReturnType<typeof coverOf> } | null {
  const until = preset !== null && coverOf(items, preset, now, tz, ridesCleared).net > 0 ? preset : null;
  const cover = coverOf(items, until, now, tz, ridesCleared);
  return cover.net > 0 ? { until, cover } : null;
}

/** "Sun 16 Nov" — a calendar day, never shifted by a timezone. */
const dayLabel = (day: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(Date.parse(`${day}T12:00:00Z`));

/** +240.00 / −240.00 — owed to my side / owed by it. */
const signed = (n: number, currency: string, locale: string) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${formatMoney(Math.abs(n), currency, locale)}`;

// ---------- the weekly report: To settle (2.11), and the week's own lines (2.16) ----------

export function DueSection({ report, onChanged }: { report: WeeklyReport; onChanged: () => unknown }) {
  const { t } = useI18n();
  const app = useApp();
  const [note, setNote] = useState<string | null>(null);
  // 2.15 (FR-361): the side whose dobry Pancio the server answered "changed" — kept here, by the
  // side's names, not in the line: the reload may pick another person of that side as the line's
  // party, and the line must still explain its new numbers.
  const [changedWho, setChangedWho] = useState<string | null>(null);
  if (!report.due.length && !report.settlements.length && !note && !changedWho) return null;
  // A line's key is its side, the same across reloads (sideKeys).
  const keys = sideKeys(report.due);
  const changedGone = changedWho !== null && !report.due.some((d) => d.who === changedWho);
  return (
    <section className="card stack" data-testid="due">
      <div className="row spread">
        <strong className="due-title">
          <Icon name="wallet" className="ico-inline" /> {t("due.title")}
        </strong>
        <InfoTip text={t(hasFeature(app.deployment, "settlePeriod") ? "due.hintPeriod" : "due.hint")} testId="due" />
      </div>
      {note && (
        <Notice kind="ok">
          <span data-testid="due-note">{note}</span>
        </Notice>
      )}
      {changedGone && (
        <p className="form-error" role="alert" data-testid="due-changed-gone">
          {t("due.changedGone", { who: changedWho })}
        </p>
      )}
      {report.due.length === 0 ? (
        <p className="muted" data-testid="due-none">
          {t("due.allSettled")}
        </p>
      ) : (
        report.due.map((d, i) => (
          <DueItemLine
            key={keys[i]}
            line={d}
            currency={report.currency}
            week={report.week}
            onNote={setNote}
            onChanged={onChanged}
            changed={changedWho === d.who}
            onSettleChanged={(on) => setChangedWho(on ? d.who : null)}
          />
        ))
      )}
      {report.settlements.length > 0 && (
        <>
          <h3 className="due-history">{t("due.history")}</h3>
          {report.settlements.map((s) => (
            <SettlementItem key={s.id} s={s} currency={report.currency} onChanged={onChanged} />
          ))}
        </>
      )}
    </section>
  );
}

/**
 * 2.16 (FR-365, PAY-3): the week shown, per other side — "this week: 240 to pay" (an earlier week by
 * its dates: "3–9 Nov: 240 to pay"), leading to Settle up.
 */
export function WeekDueLines({ report }: { report: WeeklyReport }) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const lines = report.weekDue ?? [];
  if (!hasFeature(app.deployment, "settlePeriod") || !lines.length) return null;
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const thisWeek = report.week >= weekOf(store.serverNow(), tz);
  const range = periodText(report.week, addDays(report.week, 6), lang);
  const keys = sideKeys(lines);
  return (
    <section className="card stack" data-testid="week-due">
      {lines.map((d, i) => {
        const amount = formatMoney(Math.abs(d.net), report.currency, locale);
        const text = thisWeek
          ? d.net > 0
            ? t("settle.weekIn", { amount })
            : d.net < 0
              ? t("settle.weekOut", { amount })
              : t("settle.weekEven")
          : d.net > 0
            ? t("settle.rangeIn", { range, amount })
            : d.net < 0
              ? t("settle.rangeOut", { range, amount })
              : t("settle.rangeEven", { range });
        return (
          <button
            key={keys[i]}
            type="button"
            className="row spread week-due"
            onClick={() => store.openPanel("settle", settleArg(d.party, report.week))}
            data-testid="week-due-line"
          >
            <span>
              <strong>{d.who}</strong> · {text}
            </span>
            <Icon name="chevron" />
          </button>
        );
      })}
    </section>
  );
}

function DueItemLine({
  line,
  currency,
  week,
  onNote,
  onChanged,
  changed,
  onSettleChanged
}: {
  line: DueLine;
  currency: string;
  /** The report's week: Settle up opens with it as the period's default (2.16). */
  week: string;
  onNote: (n: string) => void;
  onChanged: () => unknown;
  /** 2.15 (FR-361, feature settleCheck): the server settled nothing — the numbers moved since the dialog (kept by DueSection). */
  changed: boolean;
  onSettleChanged: (on: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const [busy, run, error] = useBusy();
  const [asking, setAsking] = useState(false);
  const checked = hasFeature(app.deployment, "settleCheck");
  const period = hasFeature(app.deployment, "settlePeriod");
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const now = store.serverNow();
  const fmt = (n: number) => formatMoney(n, currency, locale);
  const amount = fmt(Math.abs(line.net));
  const recently = line.remindedAt !== null && now < line.remindedAt + REMIND_MS;
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: tz }).format(line.since);
  const question = t(line.net > 0 ? "due.confirmIn" : line.net < 0 ? "due.confirmOut" : "due.confirmEven", { amount, who: line.who });
  return (
    <div className="due-item stack" data-testid="due-line">
      <LineHead line={line} currency={currency} />
      <small className="muted">{t("due.since", { date, count: line.count })}</small>
      {changed && (
        <p className="form-error" role="alert" data-testid="due-changed">
          {t("due.changed", { amount: fmt(Math.abs(line.net)), count: line.count })}
        </p>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="row due-actions">
        {line.net > 0 && (
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={busy || recently}
            onClick={() =>
              void run(async () => {
                await store.api.remindPayment(line.party);
                onNote(t("due.remindSent", { who: line.who }));
                onChanged();
              })
            }
            data-testid="due-remind"
          >
            {recently ? t("due.reminded", { ago: agoText(line.remindedAt!, now, locale) }) : t("due.remind")}
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={busy}
          onClick={() => (period ? store.openPanel("settle", settleArg(line.party, week)) : setAsking(true))}
          data-testid="due-settle"
        >
          <Icon name="check" className="ico-inline" /> {t("due.settle")}
        </button>
      </div>
      <Confirm
        open={asking}
        message={question}
        confirmLabel={t("due.settle")}
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          onSettleChanged(false);
          void run(async () => {
            if (!checked) {
              await store.api.settleUp(line.party);
              onNote(t("due.settled", { who: line.who }));
              await onChanged();
              return;
            }
            // 2.15 (FR-361): exactly what the dialog showed — or nothing, and the fresh numbers to confirm
            try {
              const res = await store.api.settleUp(line.party, { net: line.net, count: line.count });
              onNote(t("due.settledAmount", { amount: fmt(Math.abs(res.net)), count: res.count, who: line.who }));
            } catch (e) {
              if (!(e instanceof ServerError && e.code === "changed")) throw e;
              await onChanged();
              // (DueSection keeps it by the side: this line may have been remounted, or be gone, by now)
              onSettleChanged(true);
              return;
            }
            await onChanged();
          });
        }}
      />
    </div>
  );
}

/** A side's names, the net, and the two ways (services, rides) when not zero. */
function LineHead({ line, currency }: { line: DueLine; currency: string }) {
  const { t, locale } = useI18n();
  const app = useApp();
  const fmt = (n: number) => formatMoney(n, currency, locale);
  // 2.23 (FR-416): rides are listed but cleared by dobry Pancio, outside the net
  const rides = hasFeature(app.deployment, "ridesCleared") ? "due.ridesCleared" : null;
  const parts = [
    { v: line.theyOwe.services, key: "due.theyOweLine", what: "due.services" },
    { v: line.theyOwe.rides, key: rides ?? "due.theyOweLine", what: "due.rides" },
    { v: line.weOwe.services, key: "due.weOweLine", what: "due.services" },
    { v: line.weOwe.rides, key: rides ?? "due.weOweLine", what: "due.rides" }
  ] as const;
  return (
    <>
      <div className="row spread">
        <strong>{line.who}</strong>
        <span className={`due-net${line.net > 0 ? " due-in" : line.net < 0 ? " due-out" : ""}`} data-testid="due-net">
          {t(line.net > 0 ? "due.owedToYou" : line.net < 0 ? "due.youOwe" : "due.even")}
          {line.net !== 0 && ` ${fmt(Math.abs(line.net))}`}
        </span>
      </div>
      {parts
        .filter((p) => p.v !== 0) // below 0: a correction after a dobry Pancio, owed back
        .map((p) => (
          <div key={`${p.key}-${p.what}`} className="row spread due-part">
            <small className="muted">{t(p.key, { what: t(p.what) })}</small>
            <small>{fmt(p.v)}</small>
          </div>
        ))}
    </>
  );
}

function SettlementItem({ s, currency, onChanged }: { s: SettlementView; currency: string; onChanged: () => unknown }) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const [busy, run, error] = useBusy();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const amount = formatMoney(s.amount, currency, locale);
  const ago = agoText(s.at, store.serverNow(), locale);
  const what =
    s.direction === "in" ? t("due.in", { who: s.who, amount }) : s.direction === "out" ? t("due.out", { who: s.who, amount }) : t("due.evenWith", { who: s.who });
  // 2.16 (FR-371): a dobry Pancio with its period ("everything": up to the day it was pressed); one
  // from before 2.16 has none and reads as it always did.
  const period = s.periodFrom ? periodText(s.periodFrom, s.periodTo ?? localDate(s.at, tz), lang) : null;
  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await store.api.commentSettlement(s.id, text);
      setText("");
      onChanged();
    });
  };
  return (
    <div className="due-item stack" data-testid="settlement">
      {period ? (
        <>
          <button type="button" className="row spread ledger-week" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="settlement-open">
            <strong className={s.direction === "in" ? "due-in" : undefined}>{what}</strong>
            <Icon name="chevron" />
          </button>
          <small className="muted" data-testid="settlement-period">
            {t("settle.historyLine", { period, items: itemsText(s.count, lang), amount, by: s.by, ago })}
          </small>
          {open && <ItemList items={s.items ?? []} currency={currency} testId="settlement-items" />}
        </>
      ) : (
        <>
          <strong className={s.direction === "in" ? "due-in" : undefined}>{what}</strong>
          <small className="muted">{t("due.by", { by: s.by, ago })}</small>
        </>
      )}
      {s.comment && (
        <p className="due-comment" data-testid="settlement-comment">
          {t("due.commentBy", { by: s.comment.by, text: s.comment.text })}
        </p>
      )}
      {s.canComment && (
        <form className="stack" onSubmit={send}>
          <label className="field">
            <span>{t("due.comment")}</span>
            <textarea
              rows={2}
              maxLength={COMMENT_MAX}
              value={text}
              placeholder={t("due.commentPlaceholder")}
              onChange={(e) => setText(e.target.value)}
              data-testid="settlement-comment-input"
            />
          </label>
          {error && <p className="form-error">{error}</p>}
          <button type="submit" className="btn btn-secondary btn-small" disabled={busy || !text.trim()} data-testid="settlement-comment-send">
            {t("due.commentSend")}
          </button>
        </form>
      )}
    </div>
  );
}

/** Items of a week or of a settlement: date, service or ride, amount, tip, "changed after settling". */
function ItemList({ items, currency, testId }: { items: readonly (DueItem | SettledItem)[]; currency: string; testId: string }) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const services = app.deployment?.services ?? [];
  const cleared = hasFeature(app.deployment, "ridesCleared");
  const day = (ms: number) => new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(ms);
  return (
    <ul className="ledger-items" data-testid={testId}>
      {items.map((i) => {
        const e = i.serviceId ? services.find((s) => s.id === i.serviceId) : undefined;
        const name = i.kind === "ride" ? t("settle.ride") : localText(e?.name, lang) || i.serviceId || "";
        const extra = [
          "tip" in i && i.tip ? t("settle.tip", { amount: formatMoney(i.tip, currency, locale) }) : "",
          "changed" in i && i.changed ? t("settle.changed") : "",
          // 2.23 (FR-416): a ride's price is cleared by dobry Pancio, not paid
          i.kind === "ride" && cleared ? t("settle.rideCleared") : ""
        ].filter(Boolean);
        const v = i.direction === "in" ? i.amount : -i.amount;
        return (
          <li key={`${i.kind}-${i.id}`} data-testid="ledger-item">
            <span>
              {i.at !== null ? `${day(i.at)} · ` : ""}
              {name}
              {extra.length > 0 && <small className="muted"> · {extra.join(" · ")}</small>}
            </span>
            <span className={v > 0 ? "due-in" : v < 0 ? "due-out" : undefined}>{signed(v, currency, locale)}</span>
          </li>
        );
      })}
    </ul>
  );
}

// ---------- 2.16: the Settle up panel (FR-366–379) ----------

/**
 * Settle up (panel "settle", arg = settleArg(party, week)): opened from the report's To settle and
 * week lines, from ./?open=settle and from every pay_* notification (that side first). Without the
 * server's settlePeriod (V89) it shows the 2.15 To settle section.
 */
export function SettlePanel() {
  const { t } = useI18n();
  const app = useApp();
  const panelArg = usePanelArg();
  const store = useStore();
  const { party, week } = parseSettleArg(panelArg);
  const [report, setReport] = useState<WeeklyReport | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      setReport(await store.api.report(null, "me"));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [store]);
  const listsKey = useListsKey();
  useEffect(() => {
    void load();
  }, [load, listsKey]);
  const period = hasFeature(app.deployment, "settlePeriod");
  return (
    <Panel title={t("settle.title")} onClose={() => store.closePanel()}>
      {failed && !report ? (
        <div className="row spread">
          <p className="form-error">{t("report.error")}</p>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      ) : !report ? (
        <p className="muted">{t("common.loading")}</p>
      ) : period ? (
        <Ledgers report={report} focus={party} fromWeek={week} onChanged={load} />
      ) : (
        <DueSection report={report} onChanged={load} />
      )}
    </Panel>
  );
}

function Ledgers({ report, focus, fromWeek, onChanged }: { report: WeeklyReport; focus: string | null; fromWeek: string | null; onChanged: () => Promise<void> }) {
  const { t } = useI18n();
  const [note, setNote] = useState<string | null>(null);
  // The side the link was about first (by any of its people); the others as the report orders them.
  const lines = [...report.due].sort((a, b) => Number(sameSide(b, focus)) - Number(sameSide(a, focus)));
  const keys = sideKeys(lines);
  return (
    <>
      <section className="card stack" data-testid="settle">
        <div className="row spread">
          <strong className="due-title">
            <Icon name="wallet" className="ico-inline" /> {t("due.title")}
          </strong>
          <InfoTip text={t("settle.hint")} testId="settle" />
        </div>
        {note && (
          <Notice kind="ok">
            <span data-testid="settle-note">{note}</span>
          </Notice>
        )}
        {lines.length === 0 ? (
          <p className="muted" data-testid="due-none">
            {t("due.allSettled")}
          </p>
        ) : (
          lines.map((l, i) => (
            <SideLedger key={keys[i]} line={l} currency={report.currency} fromWeek={sameSide(l, focus) || !focus ? fromWeek : null} onChanged={onChanged} onNote={setNote} />
          ))
        )}
      </section>
      {report.settlements.length > 0 && (
        <section className="card stack" data-testid="settle-history">
          <h3 className="due-history">{t("due.history")}</h3>
          {report.settlements.map((s) => (
            <SettlementItem key={s.id} s={s} currency={report.currency} onChanged={onChanged} />
          ))}
        </section>
      )}
    </>
  );
}

function SideLedger({
  line,
  currency,
  fromWeek,
  onChanged,
  onNote
}: {
  line: DueLine;
  currency: string;
  fromWeek: string | null;
  onChanged: () => Promise<void>;
  onNote: (n: string) => void;
}) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const [busy, run, error] = useBusy();
  const [items, setItems] = useState<DueItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const [changed, setChanged] = useState(false);
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const now = store.serverNow();
  const loadItems = useCallback(async () => {
    try {
      setItems(await store.api.dueItems(line.party));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [store, line.party]);
  useEffect(() => {
    void loadItems();
  }, [loadItems, line.net, line.count]);
  const current = weekOf(now, tz);
  const cleared = hasFeature(app.deployment, "ridesCleared");
  const weeks = items ? ledgerWeeks(items, cleared) : [];
  const choice = items ? settleOptions(items, now, tz, fromWeek) : null;
  const recently = line.remindedAt !== null && now < line.remindedAt + REMIND_MS;
  const fmt = (n: number) => formatMoney(Math.abs(n), currency, locale);
  // Review of 2.16 (FR-368): the reminder is the sheet's default period only when that period is owed
  // to my side, else everything — and the button says what it asks for
  const remind = items && choice ? reminderOf(items, choice.preset, now, tz, cleared) : null;
  const remindVars = remind ? { amount: fmt(remind.cover.net), period: periodText(remind.cover.from, remind.cover.to, lang), who: line.who } : null;
  return (
    <div className="due-item stack" data-testid="settle-side">
      <LineHead line={line} currency={currency} />
      {failed && <p className="form-error">{t("settle.loadError")}</p>}
      {!items && !failed && <small className="muted">{t("common.loading")}</small>}
      {weeks.map((w) => {
        const label =
          w.week >= current
            ? t("settle.thisWeek", { items: itemsText(w.count, lang), amount: signed(w.net, currency, locale) })
            : t("settle.week", { range: periodText(w.week, addDays(w.week, 6), lang), items: itemsText(w.count, lang), amount: signed(w.net, currency, locale) });
        return (
          <div key={w.week} className="stack" data-testid="ledger-week">
            <button type="button" className="row spread ledger-week" aria-expanded={open === w.week} onClick={() => setOpen(open === w.week ? null : w.week)}>
              <span>{label}</span>
              <Icon name="chevron" />
            </button>
            {open === w.week && <ItemList items={w.items} currency={currency} testId="ledger-items" />}
          </div>
        );
      })}
      {changed && (
        <p className="form-error" role="alert" data-testid="settle-changed">
          {t("settle.changedAgain")}
        </p>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="row due-actions">
        {(remind || (!items && line.net > 0)) && (
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={busy || recently || !remind}
            onClick={() =>
              void run(async () => {
                // 2.16 (FR-368): the reminder names its period (null: everything)
                await store.api.remindPayment(line.party, remind!.until);
                onNote(t(remind!.until ? "settle.remindSent" : "settle.remindSentAll", remindVars!));
                await onChanged();
              })
            }
            data-testid="due-remind"
          >
            {recently
              ? t("due.reminded", { ago: agoText(line.remindedAt!, now, locale) })
              : remind
                ? t(remind.until ? "settle.remind" : "settle.remindAll", remindVars!)
                : t("due.remind")}
          </button>
        )}
        <button type="button" className="btn btn-primary btn-small" disabled={busy || !items?.length} onClick={() => setSheet(true)} data-testid="due-settle">
          <Icon name="check" className="ico-inline" /> {t("due.settle")}
        </button>
      </div>
      {sheet && items && choice && (
        <SettleSheet
          who={line.who}
          items={items}
          options={choice.options}
          preset={choice.preset}
          currency={currency}
          onCancel={() => setSheet(false)}
          onSettle={(until, cover) => {
            setSheet(false);
            setChanged(false);
            void run(async () => {
              try {
                const res = await store.api.settleUp(line.party, { net: cover.net, count: cover.count }, until);
                const period = periodText(res.from ?? cover.from, res.to ?? cover.to, lang);
                const rest = res.restCount ? ` ${t("settle.doneRest", { amount: fmt(res.rest ?? 0) })}` : "";
                onNote(`${t("settle.done", { amount: fmt(res.net), period, items: itemsText(res.count, lang), who: line.who })}${rest}`);
              } catch (e) {
                if (!(e instanceof ServerError && e.code === "changed")) throw e;
                setChanged(true);
              }
              await onChanged();
              await loadItems();
            });
          }}
        />
      )}
    </div>
  );
}

/** dobry Pancio's sheet (FR-366): up to which day, what that covers, and the button with the amount. */
function SettleSheet({
  who,
  items,
  options,
  preset,
  currency,
  onCancel,
  onSettle
}: {
  who: string;
  items: DueItem[];
  options: (string | null)[];
  preset: string | null;
  currency: string;
  onCancel: () => void;
  onSettle: (until: string | null, cover: ReturnType<typeof coverOf>) => void;
}) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const [until, setUntil] = useState<string | null>(preset);
  const cover = coverOf(items, until, store.serverNow(), tz, hasFeature(app.deployment, "ridesCleared"));
  const amount = formatMoney(Math.abs(cover.net), currency, locale);
  const vars = { amount, period: periodText(cover.from, cover.to, lang), items: itemsText(cover.count, lang) };
  const title = t("settle.upTo", { who });
  return (
    <div className="modal-backdrop" role="presentation" onClick={onCancel}>
      <div className="modal stack" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()} data-testid="settle-sheet">
        <strong>{title}</strong>
        <fieldset className="settle-options">
          <legend className="sr-only">{title}</legend>
          {options.map((o) => (
            <label key={o ?? "all"} className="settle-option">
              <input type="radio" name="settle-until" checked={until === o} onChange={() => setUntil(o)} data-testid={`settle-option-${o ?? "all"}`} />
              <span>{o ? dayLabel(o, locale) : t("settle.everything")}</span>
            </label>
          ))}
        </fieldset>
        <p className="settle-cover" data-testid="settle-cover">
          {cover.count === 0
            ? t("due.allSettled")
            : cover.net > 0
              ? t("settle.coverIn", vars)
              : cover.net < 0
                ? t("settle.coverOut", vars)
                : t("settle.coverEven", vars)}
        </p>
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={onCancel} autoFocus>
            {t("settle.notNow")}
          </button>
          <button type="button" className="btn btn-primary" disabled={cover.count === 0} onClick={() => onSettle(until, cover)} data-testid="settle-confirm">
            {t("settle.confirm", { amount })}
          </button>
        </div>
      </div>
    </div>
  );
}
