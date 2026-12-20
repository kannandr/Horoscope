"use client";

import { useState } from "react";
import { useLanguage } from "@/app/components/LanguageProvider";
import { usePhoneLayout } from "@/app/components/usePhoneLayout";
import type { MuhurtaResponse, Observer } from "@/app/lib/api";
import { dateOnly, timeOnly } from "@/app/lib/api";
import type { Message, Translator } from "@/app/lib/messages";
import { DEFAULT_MUHURTA_QUERY, parseMuhurtaQuery } from "@/app/lib/muhurtaParse";

export type AuspiciousNotice = {
  title: Message;
  body: Message;
};

// The engine returns English text, including comma-separated period names.
// Keep unknown explanations visible if the service adds a new rule.
function windowText(text: string, t: Translator, term: (name: string) => string): string {
  switch (text) {
    case "Strong candidate":
    case "Usable candidate":
    case "Shukla paksha is preferred by this preset":
    case "Overlaps Abhijit Muhurta":
    case "Outside sunrise-to-sunset bounds":
      return t(text);
  }
  const [label, name] = text.split(": ");
  if (name) {
    switch (label) {
      case "Favorable nakshatra":
        return t("Favorable nakshatra: {name}", { name: term(name) });
      case "Supportive hora":
        return t("Supportive hora: {name}", { name: term(name) });
      case "Less preferred hora":
        return t("Less preferred hora: {name}", { name: term(name) });
      case "Avoided tithi in Tamil preset":
        return t("Avoided tithi in Tamil preset: {name}", { name: term(name) });
    }
  }
  if (text.startsWith("Overlaps ")) {
    const periods = text.slice("Overlaps ".length).split(", ").map(term).join(", ");
    return t("Overlaps {periods}", { periods });
  }
  return text;
}

export function AuspiciousView({
  anchorDate,
  observer,
  result,
  busy,
  notice,
  submittedQuery,
  onSearch,
  onAnchorDateChange
}: {
  anchorDate: string;
  observer: Observer;
  result: MuhurtaResponse | null;
  busy: boolean;
  notice: AuspiciousNotice | null;
  submittedQuery: string | null;
  onSearch: (query: string) => void;
  onAnchorDateChange: (iso: string) => void;
}) {
  const { language, t, term, formatDateLong } = useLanguage();
  const phone = usePhoneLayout();
  const [draft, setDraft] = useState<string | null>(null);
  const searched = submittedQuery ?? t(DEFAULT_MUHURTA_QUERY);
  const query = draft ?? searched;
  const summary = anchorDate && (submittedQuery !== null || result)
    ? parseMuhurtaQuery(searched, anchorDate, t, formatDateLong).interpretation
    : null;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    onSearch(query);
  }

  return (
    <section className="auspicious-view" aria-busy={busy} lang={language}>
      <header className="auspicious-header">
        {!phone && <h2 className="auspicious-title">{t("Auspicious times")}</h2>}
        <p className="auspicious-lede muted">
          {t("Enter a date range or number of days and a minimum duration. The same South Indian (Tamil) rules apply to all events. Event and nakshatra names do not filter the results.")}
        </p>
      </header>

      <form className="auspicious-form" onSubmit={submit}>
        <label className="auspicious-query-label">
          <span className="anga-label">{t("Ask")}</span>
          <textarea
            className="auspicious-query"
            rows={phone ? 2 : 4}
            value={query}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("Example: Next 10 days, at least 1 hour")}
            spellCheck={true}
          />
        </label>
        <div className="auspicious-actions">
          <label className="auspicious-start-date">
            <span className="anga-label">{t("Start date")}</span>
            <input
              type="date"
              value={anchorDate}
              onChange={(e) => onAnchorDateChange(e.target.value)}
            />
          </label>
          <button type="submit" className="pri auspicious-submit" disabled={busy}>
            {busy ? t("Searching…") : t("Find windows")}
          </button>
        </div>
      </form>

      {summary ? (
        <aside className="auspicious-interpretation" role="note">
          <span className="anga-label">{t("How we read that")}</span>
          <p>{summary}</p>
        </aside>
      ) : null}

      {notice ? (
        <aside className="day-detail-notice" role="alert" aria-live="polite">
          <span className="day-detail-notice-title">{t(notice.title)}</span>
          <span className="day-detail-notice-body">{t(notice.body)}</span>
        </aside>
      ) : null}

      <div className="auspicious-meta muted">
        <span>
          {t("Location")}: {observer.latitude.toFixed(4)}°, {observer.longitude.toFixed(4)}° · {observer.timezone}
        </span>
      </div>

      {result && result.windows.length === 0 && !notice ? (
        <p className="auspicious-empty muted">{t("No scored windows in this range — try widening dates or lowering the minimum duration.")}</p>
      ) : null}

      {result && result.windows.length > 0 ? (
        <ol className="auspicious-window-groups">
          {groupWindowsByDate(result.windows).map((group) => (
            <li key={group.date} className="auspicious-window-group">
              <h3 className="auspicious-window-group-head">
                <span className="auspicious-window-date">{formatDateLong(group.date)}</span>
                <span className="auspicious-window-count">
                  {group.windows.length === 1 ? t("1 window") : t("{count} windows", { count: group.windows.length })}
                </span>
              </h3>
              <ul className="auspicious-windows">
                {group.windows.map((w, i) => (
                  <li
                    key={`${w.start_local}-${w.score}-${i}`}
                    className="auspicious-window-card"
                  >
                    <div className="auspicious-window-head">
                      <span className="auspicious-window-label">{windowText(w.label, t, term)}</span>
                      <span className="auspicious-window-score">{t("score {score}", { score: w.score })}</span>
                    </div>
                    <div className="auspicious-window-time">
                      {!phone && <span className="auspicious-window-date-inline">{formatDateLong(dateOnly(w.start_local))}</span>}
                      <span className="auspicious-window-time-range">
                        {timeOnly(w.start_local)} – {timeOnly(w.end_local)}
                      </span>
                      <span className="auspicious-window-duration">· {t("{minutes} min", { minutes: w.duration_minutes })}</span>
                    </div>
                    {w.reasons.length > 0 && <WindowReasons reasons={w.reasons} compact={phone} />}
                    {w.exclusions.length > 0 ? (
                      <ul className="auspicious-exclusions">
                        {w.exclusions.map((x) => (
                          <li key={x}>{windowText(x, t, term)}</li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      ) : null}

      {!result && !busy ? (
        <p className="muted auspicious-hint">{t("Submit the form to search from your start date.")}</p>
      ) : null}
    </section>
  );
}

function WindowReasons({ reasons, compact }: { reasons: string[]; compact: boolean }) {
  const { t, term } = useLanguage();
  const list = (
    <ul className="auspicious-reasons">
      {reasons.map((r) => <li key={r}>{windowText(r, t, term)}</li>)}
    </ul>
  );
  return compact ? (
    <details>
      <summary>{t("Why this time?")}</summary>
      {list}
    </details>
  ) : list;
}

/** Group muhurta windows by their local civil date so users can scan day-by-day. */
function groupWindowsByDate(windows: MuhurtaResponse["windows"]): Array<{
  date: string;
  windows: MuhurtaResponse["windows"];
}> {
  const buckets = new Map<string, MuhurtaResponse["windows"]>();
  for (const w of windows) {
    const key = dateOnly(w.start_local);
    const list = buckets.get(key) ?? [];
    list.push(w);
    buckets.set(key, list);
  }
  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, ws]) => ({ date, windows: ws }));
}
