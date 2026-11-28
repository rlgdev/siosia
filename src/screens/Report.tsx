// 2.6 H1 → Weekly report (FR-280–283): one week, Monday to Sunday in the deployment's timezone —
// Spent (services as a client, rides as a passenger), Earned (services as a provider, rides as a
// driver), the balance; ‹ › steps a week (52 back at most); a member of a family switches to Family
// (the sums of all its members, one line each). Opened from H1 and from ./?open=report&week=.
// 2.11 (FR-321–325): what is still to pay between my side and the others, a reminder to pay and
// dobry Pancio (SettleUp), and each week's lines say how much of them is still to pay.
// 2.16 (FR-365): per other side what of the week shown is still to pay, leading to Settle up.
// 2.16 (FR-378, PAY-10): the Family scope shows work inside the family apart ("Inside the family").
// 2.16 (FR-381, APP-2): the latest answer wins — a slower answer for another week or scope is dropped.

import { useCallback, useEffect, useRef, useState } from "react";
import { InfoTip } from "../components/InfoTip";
import { Icon } from "../components/Icon";
import { Money, Panel } from "../components/ui";
import { addDays, weekOf } from "../core/time";
import type { ReportSide, WeeklyReport } from "../core/types";
import { useI18n } from "../i18n";
import { useApp, useListsKey, useStore, usePanelArg } from "../state/store";
import { durationText, EntryIcon, localText } from "./Catalog";
import { DueSection, WeekDueLines } from "./SettleUp";

const WEEKS_BACK = 52;

export function ReportPanel() {
  const { t, locale } = useI18n();
  const app = useApp();
  const panelArg = usePanelArg();
  const store = useStore();
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const current = weekOf(store.serverNow(), tz);
  // Review of 2.16 (FR-381): back from Settle up (or any panel over the report) lands on the week and
  // scope the user had stepped to — kept in the report's own history entry
  const kept = store.panelView();
  const [week, setWeek] = useState<string>(() =>
    kept?.week && /^\d{4}-\d{2}-\d{2}$/.test(kept.week) && kept.week <= current && kept.week >= addDays(current, -7 * WEEKS_BACK)
      ? weekOf(Date.parse(`${kept.week}T12:00:00Z`), tz)
      : panelArg
        ? weekOf(Date.parse(`${panelArg}T12:00:00Z`), tz)
        : current
  );
  const [scope, setScope] = useState<"me" | "family">(() => (kept?.scope === "family" ? "family" : "me"));
  useEffect(() => {
    store.keepPanelView({ week, scope });
  }, [store, week, scope]);
  // The report with what it was asked for ("week|scope"), so one never shows under another's toggle
  const [got, setGot] = useState<{ key: string; report: WeeklyReport } | null>(null);
  const [failed, setFailed] = useState(false);
  const asked = useRef(0);
  const load = useCallback(async () => {
    const n = ++asked.current;
    const key = `${week}|${scope}`;
    try {
      const r = await store.api.report(week, scope);
      if (n !== asked.current) return; // a newer question is out: its answer wins
      setGot({ key, report: r });
      setFailed(false);
    } catch {
      if (n === asked.current) setFailed(true);
    }
  }, [store, week, scope]);
  const report = got?.report ?? null;
  const listsKey = useListsKey();
  useEffect(() => {
    void load();
  }, [load, listsKey]);

  const day = (ms: number) => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: tz }).format(ms);
  const shown = got && got.key === `${week}|${scope}` && got.report.week === week ? got.report : null;
  const oldest = addDays(current, -7 * WEEKS_BACK);

  return (
    <Panel title={t("report.title")} onClose={() => store.closePanel()}>
      <section className="card stack" data-testid="report">
        <div className="row spread">
          <button type="button" className="icon-btn" aria-label={t("report.prev")} disabled={week <= oldest} onClick={() => setWeek(addDays(week, -7))} data-testid="report-prev">
            <Icon name="back" />
          </button>
          <strong data-testid="report-week">{shown ? `${day(shown.weekStart)} – ${day(shown.weekEnd - 1)}` : week}</strong>
          <button type="button" className="icon-btn" aria-label={t("report.next")} disabled={week >= current} onClick={() => setWeek(addDays(week, 7))} data-testid="report-next">
            <Icon name="chevron" />
          </button>
        </div>
        <div className="row spread">
          {(shown ?? report)?.hasFamily ? (
            <div className="segmented" role="group">
              {(["me", "family"] as const).map((s) => (
                <button key={s} type="button" className={scope === s ? "btn btn-primary btn-small" : "btn btn-secondary btn-small"} aria-pressed={scope === s} onClick={() => setScope(s)} data-testid={`report-${s}`}>
                  {t(s === "me" ? "report.me" : "report.family")}
                </button>
              ))}
            </div>
          ) : (
            <span />
          )}
          <InfoTip text={t("report.hint")} testId="report" />
        </div>
      </section>
      {failed && !report ? (
        <div className="row spread">
          <p className="form-error">{t("report.error")}</p>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      ) : !shown ? (
        <p className="muted">{t("common.loading")}</p>
      ) : (
        <>
          <div className="totals" data-testid="report-totals">
            <div className="total-card">
              <small>{t("report.spent")}</small>
              <strong data-testid="report-spent">
                <Money amount={shown.spent.total} currency={shown.currency} />
              </strong>
            </div>
            <div className="total-card">
              <small>{t("report.earned")}</small>
              <strong data-testid="report-earned">
                <Money amount={shown.earned.total} currency={shown.currency} />
              </strong>
            </div>
            <div className="total-card">
              <small>{t("report.net")}</small>
              <strong data-testid="report-net">
                <Money amount={shown.net} currency={shown.currency} />
              </strong>
            </div>
          </div>
          {shown.inside && shown.inside.count > 0 && (
            <div className="row spread card report-inside" data-testid="report-inside">
              <span>
                {t("report.inside")}
                <br />
                <small className="muted">{t("report.insideHint", { n: shown.inside.count })}</small>
              </span>
              <strong>
                <Money amount={shown.inside.total} currency={shown.currency} />
              </strong>
            </div>
          )}
          <WeekDueLines report={shown} />
          <DueSection report={shown} onChanged={load} />
          {!hasAny(shown.spent) && !hasAny(shown.earned) ? (
            <p className="muted" data-testid="report-empty">
              {t("report.empty")}
            </p>
          ) : (
            <>
              <Side title={t("report.spent")} side={shown.spent} currency={shown.currency} testId="report-spent-lines" />
              <Side title={t("report.earned")} side={shown.earned} currency={shown.currency} testId="report-earned-lines" />
            </>
          )}
          {shown.members && (
            <section className="card stack" data-testid="report-members">
              <strong>{t("report.members")}</strong>
              {shown.members.map((m) => (
                <div key={m.nickname} className="row spread">
                  <span>{m.nickname}</span>
                  <small className="muted">
                    {t("report.memberLine", { spent: money(m.spent, shown.currency, locale), earned: money(m.earned, shown.currency, locale) })}
                  </small>
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </Panel>
  );
}

const hasAny = (s: ReportSide) => s.services.length > 0 || s.rides.count > 0;

const money = (amount: number, currency: string, locale: string) => {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
};

/** One side's lines: per other person and service (count, time, total), then the rides. */
function Side({ title, side, currency, testId }: { title: string; side: ReportSide; currency: string; testId: string }) {
  const { t, lang, locale } = useI18n();
  const app = useApp();
  if (!hasAny(side)) return null;
  // 2.11 (FR-321): the part still to pay; nothing once it is paid
  const due = (amount: number) =>
    amount > 0 && (
      <span className="due-mark" data-testid="report-due">
        {" · "}
        {t("report.due", { amount: money(amount, currency, locale) })}
      </span>
    );
  const services = app.deployment?.services ?? [];
  return (
    <section className="card stack" data-testid={testId}>
      <div className="row spread">
        <strong>{title}</strong>
        <Money amount={side.total} currency={currency} />
      </div>
      {side.services.map((l) => {
        const e = services.find((s) => s.id === l.serviceId);
        return (
          <div key={`${l.who}-${l.serviceId}`} className="row spread report-line" data-testid="report-line">
            <span>
              {e && <EntryIcon icon={e.icon} />} {localText(e?.name, lang) || l.serviceId} · {l.who}
              <br />
              <small className="muted">
                {t("report.line", { count: l.count, time: durationText(l.minutes, t) })}
                {due(l.due)}
              </small>
            </span>
            <Money amount={l.total} currency={currency} />
          </div>
        );
      })}
      {side.rides.count > 0 && (
        <div className="row spread report-line" data-testid="report-rides">
          <span>
            <Icon name="car" className="ico-inline" /> {t("report.rides")} · {t("report.ridesCount", { n: side.rides.count })}
            <small className="muted">{due(side.rides.due)}</small>
          </span>
          <Money amount={side.rides.total} currency={currency} />
        </div>
      )}
      {/* 2.9 (FR-316): tips given or received, part of the total */}
      {side.tips > 0 && (
        <div className="row spread report-line" data-testid="report-tips">
          <span>
            <Icon name="sparkles" className="ico-inline" /> {t("report.tips")}
          </span>
          <Money amount={side.tips} currency={currency} />
        </div>
      )}
    </section>
  );
}
