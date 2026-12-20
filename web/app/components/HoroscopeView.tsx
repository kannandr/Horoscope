"use client";

import { FormEvent, useMemo, useState } from "react";
import { useLanguage } from "@/app/components/LanguageProvider";
import { usePhoneLayout } from "@/app/components/usePhoneLayout";
import type { HoroscopeResponse, HoroscopeVargaChart, Observer } from "@/app/lib/api";
import { timeOnly } from "@/app/lib/api";
import type { Translator } from "@/app/lib/messages";
import { translatePaksha } from "@/app/lib/terms";

type GeocodeResponse = {
  hits: Array<{ label: string; latitude: number; longitude: number; timezone?: string | null }>;
};

type BirthPlace = {
  label: string;
  latitude: number;
  longitude: number;
};

type HoroscopeFailure = {
  raw: string;
  geocoding: boolean;
};

const LOCATION_REQUIRED = "Enter a birth location.";
const NO_MATCH = "No address match found. Try a simpler place name.";

const GRAHA_ORDER = [
  "sun",
  "moon",
  "mars",
  "mercury",
  "jupiter",
  "venus",
  "saturn",
  "rahu",
  "ketu"
] as const;

const GRAHA_LABELS: Record<(typeof GRAHA_ORDER)[number], string> = {
  sun: "Sun",
  moon: "Moon",
  mars: "Mars",
  mercury: "Mercury",
  jupiter: "Jupiter",
  venus: "Venus",
  saturn: "Saturn",
  rahu: "Rahu",
  ketu: "Ketu"
};

const CHART_SIGNS = [
  { rashi: 12, name: "Meena", tamil: "Meenam", row: 1, col: 1 },
  { rashi: 1, name: "Mesha", tamil: "Mesham", row: 1, col: 2 },
  { rashi: 2, name: "Rishabha", tamil: "Rishabam", row: 1, col: 3 },
  { rashi: 3, name: "Mithuna", tamil: "Mithunam", row: 1, col: 4 },
  { rashi: 11, name: "Kumbha", tamil: "Kumbam", row: 2, col: 1 },
  { rashi: 4, name: "Kataka", tamil: "Kadagam", row: 2, col: 4 },
  { rashi: 10, name: "Makara", tamil: "Magaram", row: 3, col: 1 },
  { rashi: 5, name: "Simha", tamil: "Simmam", row: 3, col: 4 },
  { rashi: 9, name: "Dhanu", tamil: "Dhanusu", row: 4, col: 1 },
  { rashi: 8, name: "Vrischika", tamil: "Viruchigam", row: 4, col: 2 },
  { rashi: 7, name: "Tula", tamil: "Thulam", row: 4, col: 3 },
  { rashi: 6, name: "Kanya", tamil: "Kanni", row: 4, col: 4 }
] as const;

const CHART_LABELS = {
  lagna: "La",
  sun: "Su",
  moon: "Mo",
  mars: "Ma",
  mercury: "Me",
  jupiter: "Ju",
  venus: "Ve",
  saturn: "Sa",
  rahu: "Ra",
  ketu: "Ke"
} as const;

async function postJson<T>(url: string, payload: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    let logicalStatus = res.status;
    try {
      const j = JSON.parse(text) as {
        error?: string;
        upstreamStatus?: number;
      };
      if (typeof j.error === "string") message = j.error;
      if (typeof j.upstreamStatus === "number") logicalStatus = j.upstreamStatus;
    } catch {
      // keep raw body
    }
    throw new Error(`${logicalStatus}: ${message}`);
  }
  return (await res.json()) as T;
}

function noticeFromError({ raw, geocoding }: HoroscopeFailure, t: Translator, english: boolean) {
  const m = raw.match(/^(\d{3}):/);
  const status = m ? Number(m[1]) : null;
  const checkBirth = t("Birth details need a check");
  const failed = t("Horoscope calculation failed");
  if (raw === LOCATION_REQUIRED || raw === NO_MATCH) {
    return { title: checkBirth, body: t(raw) };
  }
  if (geocoding && !english) {
    return { title: failed, body: t("Could not look up the birth location. Please try again.") };
  }
  if (status === 503) {
    return {
      title: t("Horoscope MCP is unreachable"),
      body: t(
        "The web app could not reach horoscope-mcp. Locally, start it with scripts/restart-api.sh horoscope-mcp. In Azure, ensure HOROSCOPE_MCP_BASE_URL and MCP_SHARED_SECRET are set on the web container."
      )
    };
  }
  if (status === 401) {
    return {
      title: t("Horoscope MCP needs credentials"),
      body: t("Set MCP_SHARED_SECRET on the Next.js server so it can pass the same Bearer token as horoscope-mcp.")
    };
  }
  if (english) {
    return status === 400 ? { title: checkBirth, body: raw.replace(/^400:\s*/, "") } : { title: failed, body: raw };
  }
  // MCP tool validation failures can also arrive as a 502.
  if (/invalid timezone|invalid observer coordinates/.test(raw)) {
    return { title: checkBirth, body: t("Check the birth location and time zone.") };
  }
  if (raw.includes("horizon_end_jd_ut")) {
    return { title: checkBirth, body: t("The dasha horizon must extend to the birth date or later.") };
  }
  if (raw.includes("dasha_horizon_years")) {
    return { title: checkBirth, body: t("Enter a whole number from 0 to 80.") };
  }
  if (status === 400 || /invalid (local datetime|date)/.test(raw)) {
    return { title: checkBirth, body: t("Check the birth date, time and location.") };
  }
  return { title: failed, body: t("Please try calculating the horoscope again later.") };
}

function normalizeTime(value: string): string {
  if (/^\d\d:\d\d:\d\d$/.test(value)) return value;
  if (/^\d\d:\d\d$/.test(value)) return `${value}:00`;
  return "06:00:00";
}

function formatDeg(value: number): string {
  return `${value.toFixed(2)}°`;
}

type ChartPlacement = {
  key: keyof typeof CHART_LABELS;
  rashi_index: number;
  pada?: number;
  retrograde?: boolean;
  navamsaPart?: number;
};

function d1Placements(chart: HoroscopeResponse): ChartPlacement[] {
  return [
    {
      key: "lagna",
      rashi_index: chart.lagna.rashi_index,
      pada: chart.lagna.nakshatra_pada
    },
    ...GRAHA_ORDER.map((key) => {
      const body = chart.grahas[key];
      return { key, rashi_index: body.rashi_index, retrograde: body.retrograde };
    })
  ];
}

function d9Placements(navamsa: HoroscopeVargaChart): ChartPlacement[] {
  return [
    {
      key: "lagna",
      rashi_index: navamsa.lagna.rashi_index,
      navamsaPart: navamsa.lagna.navamsa_part
    },
    ...GRAHA_ORDER.map((key) => {
      const body = navamsa.grahas[key];
      return { key, rashi_index: body.rashi_index, navamsaPart: body.navamsa_part };
    })
  ];
}

function ChartChip({ item }: { item: ChartPlacement }) {
  const { t, term } = useLanguage();
  const name = term(item.key === "lagna" ? "Lagna" : GRAHA_LABELS[item.key]);
  let detail;
  let description;
  if (item.pada) {
    detail = t("p{number}", { number: item.pada });
    description = `${t("pada")} ${item.pada}`;
  } else if (item.navamsaPart) {
    detail = t("n{number}", { number: item.navamsaPart });
    description = t("Navamsa part {number}", { number: item.navamsaPart });
  } else if (item.retrograde) {
    detail = t("R");
    description = t("Retrograde");
  }
  return (
    <span
      className={item.key === "lagna" ? "lagna-chip" : undefined}
      role="img"
      aria-label={description ? `${name} · ${description}` : name}
      title={name}
    >
      {t(CHART_LABELS[item.key])}
      {detail ? <small>{detail}</small> : null}
    </span>
  );
}

function SouthIndianChart({
  title,
  subtitle,
  placements
}: {
  title: string;
  subtitle: string;
  placements: ChartPlacement[];
}) {
  const { language, t, term } = useLanguage();
  const phone = usePhoneLayout();
  const byRashi = new Map<number, ChartPlacement[]>();
  for (const item of placements) {
    const list = byRashi.get(item.rashi_index) ?? [];
    list.push(item);
    byRashi.set(item.rashi_index, list);
  }

  return (
    <article className="daily-card horoscope-chart-card">
      <div className="horoscope-chart-head">
        <h2>{title}</h2>
        <span>{subtitle}</span>
      </div>
      <div className="south-chart" role="group" aria-label={t("{title} South Indian chart", { title })}>
        <div className="south-chart-center">
          <strong>{title}</strong>
          <span>{t("South Indian")}</span>
        </div>
        {CHART_SIGNS.map((sign) => {
          const signPlacements = byRashi.get(sign.rashi) ?? [];
          const signName = term(sign.name);
          return (
            <section
              key={sign.rashi}
              className="south-chart-cell"
              style={{ gridRow: sign.row, gridColumn: sign.col }}
              aria-label={language === "en" ? `${signName} ${sign.tamil}` : signName}
            >
              <span className="south-chart-sign">{signName}</span>
              {language === "en" ? <span className="south-chart-tamil">{sign.tamil}</span> : null}
              <div className="south-chart-bodies">
                {signPlacements.map((item) => (
                  <ChartChip key={item.key} item={item} />
                ))}
              </div>
            </section>
          );
        })}
      </div>
      {phone && (
        <details className="placement-list">
          <summary>{t("Planet positions")}</summary>
          <dl>
            {placements.map((item) => (
              <div key={item.key}>
                <dt>{term(item.key === "lagna" ? "Lagna" : GRAHA_LABELS[item.key])}</dt>
                <dd>
                  {term(CHART_SIGNS.find((s) => s.rashi === item.rashi_index)?.name ?? "—")}
                  {item.retrograde && ` · ${t("Retrograde")}`}
                  {item.navamsaPart && ` · ${t("Navamsa part {number}", { number: item.navamsaPart })}`}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </article>
  );
}

function datePart(value: string): string {
  return value.slice(0, 10);
}

function activeMahadasha(chart: HoroscopeResponse) {
  const asOf = chart.dasha_bhukti.window.as_of_jd_ut;
  return chart.dasha_bhukti.mahadashas.find((d) => d.start_jd_ut <= asOf && asOf < d.end_jd_ut) ?? null;
}

function activeAntardasha(chart: HoroscopeResponse) {
  const asOf = chart.dasha_bhukti.window.as_of_jd_ut;
  const maha = activeMahadasha(chart);
  return maha?.antardashas.find((d) => d.start_jd_ut <= asOf && asOf < d.end_jd_ut) ?? null;
}

export function HoroscopeView({
  observer,
  placeLabel
}: {
  observer: Observer;
  placeLabel: string;
}) {
  const { language, t, term, formatDateLong } = useLanguage();
  const phone = usePhoneLayout();
  const [chartType, setChartType] = useState<"d1" | "d9">("d1");
  const english = language === "en";
  const [birthDate, setBirthDate] = useState("1990-01-01");
  const [birthTime, setBirthTime] = useState("06:00:00");
  // Only a resolved header location can seed the form. A typed birth city
  // must be resolved separately before it can supply coordinates.
  const [birthPlace, setBirthPlace] = useState<BirthPlace | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const place = birthPlace ?? { ...observer, label: placeLabel };
  const [dashaHorizonYears, setDashaHorizonYears] = useState(20);
  const [result, setResult] = useState<HoroscopeResponse | null>(null);
  const birthLocal = `${birthDate}T${normalizeTime(birthTime)}`;
  const chart = result && draft === null && result.birth.birth_local === birthLocal &&
    result.birth.timezone === observer.timezone && result.birth.latitude === place.latitude &&
    result.birth.longitude === place.longitude && result.frame.engine === observer.engine &&
    result.frame.ayanamsha === observer.ayanamsha &&
    result.dasha_bhukti.window.horizon_years_after_as_of === dashaHorizonYears ? result : null;
  const [failure, setFailure] = useState<HoroscopeFailure | null>(null);
  const [busy, setBusy] = useState(false);

  const notice = failure ? noticeFromError(failure, t, english) : null;
  const activeDasha = useMemo(() => (chart ? activeMahadasha(chart) : null), [chart]);
  const activeBhukti = useMemo(() => (chart ? activeAntardasha(chart) : null), [chart]);
  const showD9 = chartType === "d9" && !!chart?.extensions?.navamsa_d9;

  function validationProps(message: string) {
    return {
      onInvalid: (e: FormEvent<HTMLInputElement>) => e.currentTarget.setCustomValidity(english ? "" : message),
      onInput: (e: FormEvent<HTMLInputElement>) => e.currentTarget.setCustomValidity("")
    };
  }

  async function resolvePlace(): Promise<BirthPlace> {
    if (draft === null) return place;
    const query = draft.trim();
    if (!query) throw new Error(LOCATION_REQUIRED);
    const result = await postJson<GeocodeResponse>("/api/location/geocode", { query });
    const hit = result.hits[0];
    if (!hit) throw new Error(NO_MATCH);
    const next = {
      label: hit.label,
      latitude: hit.latitude,
      longitude: hit.longitude
    };
    setBirthPlace(next);
    setDraft(null);
    return next;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFailure(null);
    let geocoding = draft !== null;
    try {
      const birthPlace = await resolvePlace();
      geocoding = false;
      const data = await postJson<HoroscopeResponse>("/api/horoscope/basic", {
        birth_local: birthLocal,
        timezone: observer.timezone,
        latitude: birthPlace.latitude,
        longitude: birthPlace.longitude,
        ayanamsha: observer.ayanamsha,
        engine: observer.engine,
        dasha_horizon_years: dashaHorizonYears
      });
      setResult(data);
      setChartType("d1");
    } catch (err) {
      setResult(null);
      setFailure({ raw: err instanceof Error ? err.message : "Horoscope calculation failed", geocoding });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="horoscope-view" lang={language} aria-label={t("Horoscope")} aria-busy={busy}>
      <form className="horoscope-form" onSubmit={submit}>
        <label>
          <span className="anga-label">{t("Birth date")}</span>
          <input
            type="date"
            value={birthDate}
            onChange={(e) => setBirthDate(e.target.value)}
            {...validationProps(t("Enter a valid birth date."))}
            required
          />
        </label>
        <label>
          <span className="anga-label">{t("Birth time")}</span>
          <input
            type="time"
            step="1"
            value={birthTime}
            onChange={(e) => setBirthTime(normalizeTime(e.target.value))}
            {...validationProps(t("Enter a valid birth time."))}
            required
          />
        </label>
        <label className="horoscope-place-field">
          <span className="anga-label">{t("Birth location")}</span>
          <input
            value={draft ?? place.label}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("City, temple, hospital, or address")}
            autoComplete="off"
          />
        </label>
        <label>
          <span className="anga-label">{t("Dasha horizon")}</span>
          <input
            type="number"
            min={0}
            max={80}
            value={dashaHorizonYears}
            onChange={(e) => setDashaHorizonYears(Number(e.target.value))}
            {...validationProps(t("Enter a whole number from 0 to 80."))}
          />
        </label>
        <button type="submit" className="pri horoscope-submit" disabled={busy}>
          {busy ? t("Calculating...") : t("Calculate")}
        </button>
      </form>

      <div className="horoscope-place-meta">
        {draft === null && <span>{place.label} · {place.latitude.toFixed(4)}°, {place.longitude.toFixed(4)}°</span>}
        <span>{t("Timezone")}: {observer.timezone}</span>
      </div>

      {notice ? (
        <aside className="day-detail-notice" role="alert" aria-live="polite">
          <span className="day-detail-notice-title">{notice.title}</span>
          <span className="day-detail-notice-body">{notice.body}</span>
        </aside>
      ) : null}

      {!chart && !notice ? (
        <section className="empty horoscope-empty">
          <span className="glyph" aria-hidden>
            ✧
          </span>
          <p>{t("Enter birth details to calculate the basic South Indian natal chart.")}</p>
        </section>
      ) : null}

      {chart ? (
        <div className="horoscope-results">
          <article className="daily-card horoscope-summary">
            <h2>{t("Birth chart")}</h2>
            <div className="anga-grid horoscope-summary-grid">
              <div className="anga-tile">
                <span className="anga-label">{term("Lagna")}</span>
                <span className="anga-name">{term(chart.lagna.rashi_name)}</span>
                <span className="anga-meta">
                  {term(chart.lagna.nakshatra_name)} · {t("pada")} {chart.lagna.nakshatra_pada}
                </span>
              </div>
              <div className="anga-tile">
                <span className="anga-label">{term("Moon")}</span>
                <span className="anga-name">{term(chart.grahas.moon.rashi_name)}</span>
                <span className="anga-meta">
                  {term(chart.grahas.moon.nakshatra_name)} · {t("pada")} {chart.grahas.moon.nakshatra_pada}
                </span>
              </div>
              <div className="anga-tile">
                <span className="anga-label">{term("Sun")}</span>
                <span className="anga-name">{term(chart.grahas.sun.rashi_name)}</span>
                <span className="anga-meta">{formatDeg(chart.grahas.sun.sidereal_longitude_deg)}</span>
              </div>
              <div className="anga-tile">
                <span className="anga-label">{t("Tithi")}</span>
                <span className="anga-name">{term(chart.panchang_at_birth.tithi_name)}</span>
                <span className="anga-meta">{translatePaksha(language, chart.panchang_at_birth.paksha)}</span>
              </div>
              <div className="anga-tile">
                <span className="anga-label">{t("Current dasha")}</span>
                <span className="anga-name">{activeDasha ? term(activeDasha.lord_display_en) : "—"}</span>
                <span className="anga-meta">
                  {activeBhukti ? t("{lord} bhukti", { lord: term(activeBhukti.lord_display_en) }) : t("Bhukti unavailable")}
                </span>
              </div>
              <div className="anga-tile">
                <span className="anga-label">{t("Frame")}</span>
                <span className="anga-name">{term(chart.frame.ayanamsha)}</span>
                <span className="anga-meta">
                  {formatDeg(chart.frame.ayanamsha_deg)} · {term(chart.frame.engine)}
                </span>
              </div>
            </div>
          </article>

          <div className="horoscope-chart-grid">
            {phone && chart.extensions?.navamsa_d9 && (
              <div className="seg chart-switch">
                <button type="button" aria-pressed={!showD9} onClick={() => setChartType("d1")}>{t("Rasi / D1")}</button>
                <button type="button" aria-pressed={showD9} onClick={() => setChartType("d9")}>{t("Navamsam / D9")}</button>
              </div>
            )}
            {(!phone || !showD9) && <SouthIndianChart
              title={t("Rasi / D1")}
              subtitle={t("Sidereal natal chart")}
              placements={d1Placements(chart)}
            />}
            {chart.extensions?.navamsa_d9 ? (
              (!phone || showD9) && <SouthIndianChart
                title={t("Navamsam / D9")}
                subtitle={t("Navamsa from MCP")}
                placements={d9Placements(chart.extensions.navamsa_d9)}
              />
            ) : (
              <article className="daily-card horoscope-chart-card horoscope-chart-missing">
                <h2>{t("Navamsam / D9")}</h2>
                <p>{t("D9 is not present in this MCP response. Deploy the latest horoscope MCP build.")}</p>
              </article>
            )}
          </div>

          <div className="horoscope-grid">
            <article className="daily-card">
              <h2>{t("Navagraha")}</h2>
              <ul className="graha-list">
                {GRAHA_ORDER.map((key) => {
                  const body = chart.grahas[key];
                  return (
                    <li key={key}>
                      <span className="graha-name">
                        {term(GRAHA_LABELS[key])}
                        {body.retrograde ? (
                          <small role="img" aria-label={t("Retrograde")} title={t("Retrograde")}>{t("R")}</small>
                        ) : null}
                      </span>
                      <span className="graha-rashi">
                        {term(body.rashi_name)} · {term(body.nakshatra_name)} {body.nakshatra_pada}
                      </span>
                      <span className="graha-degree">{formatDeg(body.sidereal_longitude_deg)}</span>
                    </li>
                  );
                })}
              </ul>
            </article>

            <article className="daily-card">
              <h2>{t("Panchang at birth")}</h2>
              <dl className="tamil-dl">
                <dt>{t("Vaara")}</dt>
                <dd>{term(chart.panchang_at_birth.vaara)}</dd>
                <dt>{t("Tithi")}</dt>
                <dd>{term(chart.panchang_at_birth.tithi_name)}</dd>
                <dt>{t("Yoga")}</dt>
                <dd>{term(chart.panchang_at_birth.yoga_name)}</dd>
                <dt>{t("Karana")}</dt>
                <dd>{term(chart.panchang_at_birth.karana_name)}</dd>
                <dt>{t("Tamil month")}</dt>
                <dd>
                  {term(chart.tamil_calendar_hint.solar_month_name)}
                  {english ? ` (${chart.tamil_calendar_hint.solar_month_name_tamil})` : null}
                </dd>
                <dt>{t("Tamil year")}</dt>
                <dd>{term(chart.tamil_calendar_hint.tamil_year_name)}</dd>
              </dl>
            </article>
          </div>

          <article className="daily-card horoscope-dasha-card">
            <h2>{t("Vimshottari dasha")}</h2>
            <div className="horoscope-dasha-head">
              <span>
                {t("Moon starts in {nakshatra}; {days} days balance of {lord}.", {
                  nakshatra: term(chart.dasha_bhukti.moon_at_birth.nakshatra_name),
                  days: Math.round(chart.dasha_bhukti.moon_at_birth.balance_of_starting_mahadasha_at_birth_days),
                  lord: term(chart.dasha_bhukti.moon_at_birth.starting_mahadasha_lord)
                })}
              </span>
              <span>
                {t("As of {date} · through {end}", {
                  date: formatDateLong(datePart(chart.dasha_bhukti.window.as_of_local)),
                  end: formatDateLong(datePart(chart.dasha_bhukti.window.horizon_end_local))
                })}
              </span>
            </div>
            <ol className="dasha-list">
              {chart.dasha_bhukti.mahadashas.map((dasha) => (
                <li
                  key={`${dasha.lord}-${dasha.start_local}`}
                  className={dasha === activeDasha ? "active" : ""}
                >
                  <div className="dasha-row-head">
                    <span className="dasha-lord">
                      {term(dasha.lord_display_en)}
                      {english ? <small>{dasha.lord_display_ta}</small> : null}
                    </span>
                    <span className="dasha-range">
                      {formatDateLong(datePart(dasha.start_local))} – {formatDateLong(datePart(dasha.end_local))}
                    </span>
                  </div>
                  {dasha === activeDasha && activeBhukti ? (
                    <p className="dasha-bhukti">
                      {t("Current bhukti: {lord} · {start} – {end}", {
                        lord: term(activeBhukti.lord_display_en),
                        start: `${timeOnly(activeBhukti.start_local)} ${formatDateLong(datePart(activeBhukti.start_local))}`,
                        end: `${timeOnly(activeBhukti.end_local)} ${formatDateLong(datePart(activeBhukti.end_local))}`
                      })}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          </article>
        </div>
      ) : null}
    </section>
  );
}
