// Small shared UI pieces. Touch targets ≥ 44 px and visible focus come from theme.css (FR-072, NFR-10).

import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatMoney } from "../core/fare";
import { Icon } from "./Icon";
import { MessagesButton } from "./MessagesButton";
import { NotificationsBell } from "./Notifications";
import type { RatingSummary } from "../core/types";
import { errorMessage, useI18n } from "../i18n";
import { useApp, useStore } from "../state/store";

export function Sheet({
  children,
  className = "",
  min,
  onMin,
  summary,
  live
}: {
  children: ReactNode;
  className?: string;
  /**
   * 2.19 (FR-411, V147): a sheet the rider can lower while waiting — `min` = lowered to one line
   * (`summary`) so the whole map shows; the handle raises it again. Its content stays mounted (a
   * confirm), only hidden.
   */
  min?: boolean;
  onMin?: (min: boolean) => void;
  summary?: ReactNode;
  /** Review of 2.19: the status read out — outside the hidden body, so it is announced lowered or raised. */
  live?: ReactNode;
}) {
  const { t } = useI18n();
  const toggle = useRef<HTMLButtonElement>(null);
  if (!onMin) return <section className={`sheet ${className}`}>{children}</section>;
  return (
    <section className={`sheet sheet-collapsible${min ? " sheet-min" : ""} ${className}`} data-testid="ride-sheet" data-min={min ? "1" : undefined}>
      {live !== undefined && (
        <span className="sr-only" role="status" aria-live="polite" data-testid="sheet-live">
          {live}
        </span>
      )}
      <button
        ref={toggle}
        type="button"
        className="sheet-toggle"
        aria-expanded={!min}
        aria-label={t(min ? "sheet.show" : "sheet.hide")}
        title={t(min ? "sheet.show" : "sheet.hide")}
        onClick={() => onMin(!min)}
        data-testid="sheet-toggle"
      >
        <span className="sheet-grip" aria-hidden="true" />
        <Icon name="chevron" className="sheet-chevron" />
      </button>
      {min && (
        <button
          type="button"
          className="sheet-summary"
          onClick={() => {
            onMin(false);
            // review of 2.19: this button goes — the focus stays in the sheet, on the handle
            requestAnimationFrame(() => toggle.current?.focus());
          }}
          data-testid="sheet-summary"
        >
          {summary}
        </button>
      )}
      <div className="sheet-body" hidden={min}>
        {children}
      </div>
    </section>
  );
}

export function Notice({ kind = "info", children }: { kind?: "info" | "warn" | "error" | "ok"; children: ReactNode }) {
  return (
    <div className={`notice notice-${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

export function Money({ amount, currency }: { amount: number; currency: string }) {
  const { locale } = useI18n();
  return <span className="money">{formatMoney(amount, currency, locale)}</span>;
}

export function RatingBadge({ rating }: { rating: RatingSummary }) {
  const { t } = useI18n();
  if (rating.mean === null) return <span className="badge">{t("common.new")}</span>;
  return (
    <span className="badge" aria-label={t("common.stars", { n: rating.mean.toFixed(1) })}>
      ★ {rating.mean.toFixed(1)}
    </span>
  );
}

export function StarInput({ value, onChange, disabled }: { value: number; onChange: (n: number) => void; disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="stars" role="radiogroup">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={t("common.stars", { n })}
          className={n <= value ? "star on" : "star"}
          disabled={disabled}
          onClick={() => onChange(n)}
        >
          {n <= value ? "★" : "☆"}
        </button>
      ))}
    </div>
  );
}

/** Seconds remaining until `deadline` (server-clock ms), ticking. */
export function useCountdown(deadline: number | null): number {
  const store = useStore();
  const [now, setNow] = useState(() => store.serverNow());
  useEffect(() => {
    if (deadline === null) return;
    const id = setInterval(() => setNow(store.serverNow()), 250);
    return () => clearInterval(id);
  }, [deadline, store]);
  return deadline === null ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000));
}

/** Seconds elapsed since `start` (server-clock ms), ticking every second. */
export function useElapsed(start: number | null): number {
  const store = useStore();
  const [now, setNow] = useState(() => store.serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(store.serverNow()), 1000);
    return () => clearInterval(id);
  }, [store]);
  return start === null ? 0 : Math.max(0, Math.floor((now - start) / 1000));
}

export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export function Confirm({
  open,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
  danger
}: {
  open: boolean;
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
}) {
  const { t } = useI18n();
  if (!open) return null;
  return (
    <div className="modal-backdrop" role="presentation" onClick={onCancel}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-label={message} onClick={(e) => e.stopPropagation()}>
        <p>{message}</p>
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={onCancel} autoFocus>
            {t("common.no")}
          </button>
          <button type="button" className={danger ? "btn btn-danger" : "btn btn-primary"} onClick={onConfirm}>
            {confirmLabel ?? t("common.yes")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Top bar over the map: mode title, demo badge and the profile menu. */
export function TopBar({ title, right, onBack }: { title: string; right?: ReactNode; onBack?: () => void }) {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  return (
    <header className="topbar">
      {onBack && (
        <button type="button" className="icon-btn" aria-label={t("common.back")} onClick={onBack} data-testid="back-home">
          <Icon name="back" />
        </button>
      )}
      <button type="button" className="icon-btn" aria-label={t("common.menu")} onClick={() => store.openPanel("profile")}>
        <Icon name="menu" />
      </button>
      <h1 className="topbar-title">{title}</h1>
      {app.cfg?.backend === "mock" && <span className="badge badge-demo">DEMO</span>}
      {right}
      {/* 2.15: no Messages icon here — on a 375 px phone it squeezed the Keep-screen-on pill to
          nothing; over the map the chat is on the ride's own card, the bell and S1 lead to the rest. */}
      <NotificationsBell />
    </header>
  );
}

/** A full screen of 2.0 (C1, P1, H1): back to S1, the title, the menu; the content scrolls. */
export function Page({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  const { t } = useI18n();
  const store = useStore();
  return (
    <main className="page" data-testid={testId}>
      <header className="page-head">
        <button type="button" className="icon-btn" aria-label={t("common.back")} onClick={() => store.home()} data-testid="page-back">
          <Icon name="back" />
        </button>
        <h1>{title}</h1>
        <MessagesButton />
        <NotificationsBell />
        <button type="button" className="icon-btn page-menu" aria-label={t("common.menu")} onClick={() => store.openPanel("profile")}>
          <Icon name="menu" />
        </button>
      </header>
      <div className="page-body">{children}</div>
    </main>
  );
}

export function Panel({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <div className="panel" role="dialog" aria-modal="true" aria-label={title}>
      <header className="panel-head">
        <button type="button" className="icon-btn" aria-label={t("common.back")} onClick={onClose}>
          <Icon name="back" />
        </button>
        <h2>{title}</h2>
        <MessagesButton />
        <NotificationsBell />
      </header>
      <div className="panel-body">{children}</div>
    </div>
  );
}

export function useBusy(): [boolean, <T>(fn: () => Promise<T>) => Promise<T | undefined>, string | null, (e: string | null) => void] {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(errorMessage(t, e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return [busy, run, error, setError];
}

export { fmtKm, fmtMin } from "../i18n/format";
