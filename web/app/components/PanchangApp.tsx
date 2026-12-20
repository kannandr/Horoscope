"use client";

import { FormEvent, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type {
  CivilDayResponse,
  MonthResponse,
  MuhurtaResponse,
  Observer,
  PanchangDayResponse,
  SnapshotResponse
} from "@/app/lib/api";
import { timeOnly } from "@/app/lib/api";
import { LanguagePicker, useHydrated, useLanguage } from "@/app/components/LanguageProvider";
import { isPhoneLayout, usePhoneLayout } from "@/app/components/usePhoneLayout";
import type { Message } from "@/app/lib/messages";
import { translatePaksha } from "@/app/lib/terms";
import { AuspiciousView, type AuspiciousNotice } from "@/app/components/AuspiciousView";
import { HoroscopeView } from "@/app/components/HoroscopeView";
import { DEFAULT_MUHURTA_QUERY, parseMuhurtaQuery } from "@/app/lib/muhurtaParse";
import {
  panchangDayFromCivilAndSnapshot,
  panchangDayFromSnapshotOnly
} from "@/app/lib/panchangDayFallback";

type CalendarView = "month" | "week" | "day";
type View = CalendarView | "auspicious" | "horoscope";

/** Short banner when full-day API is unavailable (still all-local Rust). */
type DayDetailNotice = { title: Message; body: Message };

const viewLabels = {
  month: "Month", week: "Week", day: "Day", auspicious: "Auspicious", horoscope: "Horoscope"
} as const satisfies Record<View, Message>;

function muhurtaNoticeFromError(e: unknown): AuspiciousNotice {
  return {
    title: "Auspicious search failed",
    body: e instanceof Error && e.message.startsWith("400:")
      ? "Check your dates and search again."
      : "The service is unavailable. Try again later."
  };
}

type GeocodeResponse = {
  hits: Array<{ label: string; latitude: number; longitude: number; timezone?: string | null }>;
};

type ReverseResponse = {
  label: string;
  search_query: string;
  latitude: number;
  longitude: number;
  timezone?: string | null;
};

type AngaKind = "tithi" | "nakshatra";

type TransitionEvent = {
  name: string;
  kind: AngaKind;
  action: "starts" | "ends";
  timeLocal: string;
  jd: number;
  pada?: number | null;
};

const defaultObserver: Observer = {
  timezone: "America/Los_Angeles",
  latitude: 37.6819,
  longitude: -121.768,
  ayanamsha: "lahiri",
  engine: "meeus"
};

/* ============================================================
   Date helpers
   We never call toISOString() on a Date built from local time,
   because that silently converts to UTC and drifts by ±1 day
   near midnight. All date arithmetic happens on YYYY-MM-DD
   strings via Date.UTC(...) math.
   "Today" is always computed in a specific IANA timezone.
   ============================================================ */

function isoDateInTz(when: Date, timeZone: string): string {
  // en-CA gives YYYY-MM-DD ordering deterministically.
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return fmt.format(when);
}

function todayIsoInTz(timeZone: string): string {
  return isoDateInTz(new Date(), timeZone);
}

/* Wall-clock HH:MM:SS in a specific IANA timezone. Used to seed and tick the
   daily snapshot so the day view defaults to "right now" instead of noon. */
function nowTimeInTz(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(now);
}

// Offset-free manual wall times use the zone. During a repeated hour, live
// snapshots also need the selected zone's offset to identify the right instant.
function liveOffset(timeZone: string, now: Date): string {
  const zone = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(now).find((part) => part.type === "timeZoneName")?.value;
  return zone === "GMT" ? "Z" : zone?.match(/[+-]\d\d:\d\d$/)?.[0] ?? "";
}

function parseIso(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d };
}

function fmtIsoUtc(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDaysIso(iso: string, days: number): string {
  const { y, m, d } = parseIso(iso);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return fmtIsoUtc(dt);
}

function addMonthsIso(iso: string, months: number): string {
  const { y, m } = parseIso(iso);
  const dt = new Date(Date.UTC(y, m - 1 + months, 1));
  return fmtIsoUtc(dt);
}

function isoWeekday(iso: string): number {
  // Returns 0..6 with Monday = 0.
  const { y, m, d } = parseIso(iso);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // Sunday = 0
  return (wd + 6) % 7;
}

function isoWeekStart(iso: string): string {
  return addDaysIso(iso, -isoWeekday(iso));
}

function isoMonth(iso: string): { year: number; month: number } {
  const { y, m } = parseIso(iso);
  return { year: y, month: m };
}

function sameMonth(a: { year: number; month: number }, b: { year: number; month: number }): boolean {
  return a.year === b.year && a.month === b.month;
}

const TITHI_GLYPH = "◐";
const PURNIMA_GLYPH = "●";
const AMAVASYA_GLYPH = "○";
const NAKSHATRA_GLYPH = "✦";

function tithiGlyph(name?: string | null): string {
  if (!name) return TITHI_GLYPH;
  const lower = name.toLowerCase();
  if (lower.includes("purnima")) return PURNIMA_GLYPH;
  if (lower.includes("amavasya")) return AMAVASYA_GLYPH;
  return TITHI_GLYPH;
}

/** Convert a Julian Date (UT) to a HH:MM:SS string in the given IANA timezone.
 * JD epoch is 12:00 UT on January 1, 4713 BC (proleptic Julian); the Unix epoch
 * is JD 2440587.5. */
function jdToLocalTime(jd: number | null | undefined, timeZone: string): string | null {
  if (jd == null || !Number.isFinite(jd)) return null;
  const unixMs = (jd - 2440587.5) * 86_400_000;
  const dt = new Date(unixMs);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(dt);
}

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
      if (typeof j.error === "string") {
        message = j.error;
      }
      if (typeof j.upstreamStatus === "number") {
        logicalStatus = j.upstreamStatus;
      }
    } catch {
      // keep raw body
    }
    throw new Error(`${logicalStatus}: ${message}`);
  }
  return (await res.json()) as T;
}

export default function PanchangApp({ zones }: { zones: string[] }) {
  const { language, t, term } = useLanguage();
  const phone = usePhoneLayout();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [monthList, setMonthList] = useState(false);
  const [calendarView, setCalendarView] = useState<CalendarView>("month");
  const [observer, setObserver] = useState<Observer>(defaultObserver);
  const [todayIso, setTodayIso] = useState(() => todayIsoInTz(defaultObserver.timezone));
  const [date, setDate] = useState(todayIso);
  /* Lazy-init the snapshot time to the current wall clock in the default
     observer's timezone, so opening the Day view shows live data instead of
     a stale "12:00:00". A `liveTime` flag below keeps that fresh on a
     30-second tick whenever we're viewing today's day-view; manually editing
     the time input or navigating away pauses the auto-update. */
  const [time, setTime] = useState<string>(() => nowTimeInTz(defaultObserver.timezone));
  const [liveTime, setLiveTime] = useState(true);
  const [address, setAddress] = useState("");
  const [placeLabel, setPlaceLabel] = useState("Livermore, California, United States");
  const [view, setView] = useState<View>("month");
  const inCalendar = view !== "auspicious" && view !== "horoscope";
  const [month, setMonth] = useState<MonthResponse | null>(null);
  const [panchangDay, setPanchangDay] = useState<PanchangDayResponse | null>(null);
  const [snapshot, setSnapshot] = useState<SnapshotResponse | null>(null);
  const [muhurta, setMuhurta] = useState<MuhurtaResponse | null>(null);
  const [muhurtaNotice, setMuhurtaNotice] = useState<AuspiciousNotice | null>(null);
  const [muhurtaQuery, setMuhurtaQuery] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<Message | null>(null);
  const [dayDetailNotice, setDayDetailNotice] = useState<DayDetailNotice | null>(null);
  const requestId = useRef(0);
  const dayTab = useRef<HTMLButtonElement>(null);
  const placeToggle = useRef<HTMLButtonElement>(null);
  const returnScroll = useRef<number | null>(null);

  async function fetchMonth(year: number, month_: number, obs: Observer): Promise<MonthResponse> {
    return postJson<MonthResponse>("/api/panchang/month", { year, month: month_, ...obs });
  }

  async function compute(
    nextView: View = view,
    nextDate: string = date,
    nextObserver: Observer = observer,
    nextTime: string = time,
    nextQuery = muhurtaQuery,
    instant?: Date
  ) {
    const id = ++requestId.current;
    const stale = () => id !== requestId.current;
    setBusy(true);
    setError(null);
    setDayDetailNotice(null);
    if (nextView === "month" || nextView === "week") setMonth(null);
    if (nextView === "auspicious") setMuhurta(null);
    if (nextView === "day" && (nextDate !== panchangDay?.date || nextObserver !== observer)) {
      setPanchangDay(null);
      setSnapshot(null);
    }
    try {
      if (nextView === "month") {
        const m = isoMonth(nextDate);
        const data = await fetchMonth(m.year, m.month, nextObserver);
        if (!stale()) setMonth(data);
      } else if (nextView === "week") {
        const start = isoWeekStart(nextDate);
        const end = addDaysIso(start, 6);
        const startMonth = isoMonth(start);
        const endMonth = isoMonth(end);
        if (sameMonth(startMonth, endMonth)) {
          const data = await fetchMonth(startMonth.year, startMonth.month, nextObserver);
          if (!stale()) setMonth(data);
        } else {
          // Week straddles two months — fetch both so the strip is never half-empty.
          const [a, b] = await Promise.all([
            fetchMonth(startMonth.year, startMonth.month, nextObserver),
            fetchMonth(endMonth.year, endMonth.month, nextObserver)
          ]);
          // Anchor metadata to the month containing nextDate.
          const anchor = isoMonth(nextDate);
          const merged: MonthResponse = {
            year: anchor.year,
            month: anchor.month,
            timezone: a.timezone,
            days: [...a.days, ...b.days]
          };
          if (!stale()) setMonth(merged);
        }
      } else if (nextView === "day") {
        const whenLocal = `${nextDate}T${nextTime}${instant ? liveOffset(nextObserver.timezone, instant) : ""}`;
        const snap = await postJson<SnapshotResponse>("/api/panchang/snapshot", {
          when_local: whenLocal,
          ...nextObserver
        });
        if (stale()) return;
        let pd: PanchangDayResponse;
        let detailNotice: DayDetailNotice | null = null;
        try {
          pd = await postJson<PanchangDayResponse>("/api/panchang/day", {
            date: nextDate,
            day_mode: "civil_midnight",
            ...nextObserver
          });
        } catch {
          if (stale()) return;
          try {
            const civil = await postJson<CivilDayResponse>("/api/panchang/civil-day", {
              date: nextDate,
              ...nextObserver
            });
            pd = panchangDayFromCivilAndSnapshot(civil, snap);
            detailNotice = {
              title: "Partial day detail",
              body: "Tithi and Nakshatra are available. Refresh to retry the full day."
            };
          } catch {
            pd = panchangDayFromSnapshotOnly(nextDate, nextObserver.timezone, snap);
            detailNotice = {
              title: "Partial day detail",
              body: "Only the selected time is available. Try refreshing in a moment."
            };
          }
        }
        if (stale()) return;
        setSnapshot(snap);
        setPanchangDay(pd);
        setDayDetailNotice(detailNotice);
      } else if (nextView === "auspicious") {
        const parsed = parseMuhurtaQuery(nextQuery ?? DEFAULT_MUHURTA_QUERY, nextDate);
        try {
          const data = await postJson<MuhurtaResponse>("/api/muhurta/search", {
            date_start: parsed.date_start,
            date_end: parsed.date_end,
            timezone: nextObserver.timezone,
            latitude: nextObserver.latitude,
            longitude: nextObserver.longitude,
            purpose_preset: parsed.purpose_preset,
            min_duration_minutes: parsed.min_duration_minutes,
            ayanamsha: nextObserver.ayanamsha,
            engine: nextObserver.engine
          });
          if (stale()) return;
          setMuhurta(data);
          setMuhurtaNotice(null);
        } catch (muhurtaErr) {
          if (stale()) return;
          setMuhurta(null);
          setMuhurtaNotice(muhurtaNoticeFromError(muhurtaErr));
        }
      }
    } catch {
      if (stale()) return;
      setSnapshot(null);
      setPanchangDay(null);
      setError("Calculation failed. Please try again.");
    } finally {
      if (!stale()) setBusy(false);
    }
  }

  function goPrev() {
    let next = date;
    if (view === "month") next = addMonthsIso(date, -1);
    else if (view === "week") next = addDaysIso(date, -7);
    else if (view === "auspicious") next = addDaysIso(date, -7);
    else next = addDaysIso(date, -1);
    setDate(next);
    void compute(view, next);
  }

  function goNext() {
    let next = date;
    if (view === "month") next = addMonthsIso(date, 1);
    else if (view === "week") next = addDaysIso(date, 7);
    else if (view === "auspicious") next = addDaysIso(date, 7);
    else next = addDaysIso(date, 1);
    setDate(next);
    void compute(view, next);
  }

  function goToday() {
    const now = new Date();
    const today = isoDateInTz(now, observer.timezone);
    const nowT = nowTimeInTz(observer.timezone, now);
    setTodayIso(today);
    setDate(today);
    setTime(nowT);
    setLiveTime(true);
    void compute(view, today, observer, nowT, muhurtaQuery, now);
  }

  function runMuhurtaSearch(queryText: string) {
    // Only user-entered text is language-independent. Let the default follow the picker.
    const query = queryText === t(DEFAULT_MUHURTA_QUERY) ? null : queryText;
    setMuhurtaQuery(query);
    void compute("auspicious", date, observer, time, query);
  }

  /* Switch the active view. When entering the day view in live mode we
     also snap the snapshot time to "now" in the observer's timezone so the
     first fetch reflects the real wall clock instead of whatever stale time
     was last set. */
  function switchView(v: View, nextDate = date) {
    setView(v);
    if (v !== "auspicious" && v !== "horoscope") setCalendarView(v);
    setSettingsOpen(false);
    if (phone) window.scrollTo({ top: 0 });
    if (v === "day" && liveTime && nextDate === todayIso) {
      const now = new Date();
      const today = isoDateInTz(now, observer.timezone);
      const nowT = nowTimeInTz(observer.timezone, now);
      setDate(today);
      setTodayIso(today);
      setTime(nowT);
      void compute(v, today, observer, nowT, muhurtaQuery, now);
    } else {
      setDate(nextDate);
      void compute(v, nextDate);
    }
  }

  function openDay(iso: string) {
    // A drill-down is a navigation on phones. Preserve Next's history state;
    // only calendar fields belong here, never a birth form or location.
    if (phone && (view === "month" || view === "week")) {
      const state = window.history.state;
      const from = { view, date: iso, monthList, scroll: window.scrollY };
      window.history.replaceState({ ...state, panchang: from }, "");
      window.history.pushState({ ...state, panchang: { view: "day", date: iso } }, "");
    }
    switchView("day", iso);
    dayTab.current?.focus({ preventScroll: true });
    if (!phone) window.scrollTo({ top: 0 });
  }

  const restoreCalendar = useEffectEvent((event: PopStateEvent) => {
    const saved = event.state?.panchang;
    if (!phone || !saved || !["day", "week", "month"].includes(saved.view)) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(saved.date)) return;
    if (saved.view === "month") setMonthList(!!saved.monthList);
    returnScroll.current = saved.scroll ?? null;
    switchView(saved.view, saved.date);
  });
  useEffect(() => {
    window.addEventListener("popstate", restoreCalendar);
    return () => window.removeEventListener("popstate", restoreCalendar);
  }, []);
  useEffect(() => {
    if (busy || returnScroll.current === null) return;
    if (month && (view === "month" || view === "week")) {
      window.scrollTo({ top: returnScroll.current });
    }
    returnScroll.current = null;
  }, [busy, month, view]);

  /* Keyboard shortcuts: M/W/D/A/H for views, T for today, ←/→ for prev/next, / to focus search.
     Inputs and contenteditable nodes are skipped so users can type normally. */
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    function isTypingTarget(target: EventTarget | null): boolean {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el.isContentEditable === true
      );
    }
    if (e.key === "Escape" && phone && settingsOpen) {
      setSettingsOpen(false);
      placeToggle.current?.focus();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
    if (e.key === "/") {
      const el = document.querySelector<HTMLInputElement>(".locator input");
      if (el) {
        e.preventDefault();
        if (phone) setSettingsOpen(true);
        window.requestAnimationFrame(() => {
          el.focus();
          el.select();
        });
      }
      return;
    }
    const k = e.key.toLowerCase();
    if (k === "m") switchView("month");
    else if (k === "w") switchView("week");
    else if (k === "d") switchView("day");
    else if (k === "a") switchView("auspicious");
    else if (k === "h") switchView("horoscope");
    else if (k === "t") goToday();
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      if (e.key === "ArrowLeft") goPrev();
      else goNext();
    }
  });
  useEffect(() => {
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const loadInitialView = useEffectEvent(() => {
    switchView(isPhoneLayout() ? "day" : "month");
  });
  useEffect(() => {
    const requests = requestId;
    // Wait for hydration to settle. Skip the first Strict Mode mount or a
    // load superseded by a user action before starting any network work.
    const initial = requests.current;
    queueMicrotask(() => {
      if (requests.current === initial) loadInitialView();
    });
    return () => { requests.current++; };
  }, []);

  // Read the latest settings on every tick, including engine and ayanamsha.
  const tick = useEffectEvent(() => {
    if (busy) return;
    const today = todayIsoInTz(observer.timezone);
    if (liveTime && date === todayIso && (view === "day" || today !== todayIso)) {
      goToday();
    } else {
      setTodayIso(today);
    }
  });
  useEffect(() => {
    const id = window.setInterval(tick, 30_000);
    return () => window.clearInterval(id);
  }, []);

  function submit(e: FormEvent) {
    e.preventDefault();
    void searchAddress();
  }

  async function applyObserverAndRecompute(nextObserver: Observer) {
    setObserver(nextObserver);
    const now = new Date();
    const today = isoDateInTz(now, nextObserver.timezone);
    const followNow = liveTime && date === todayIso;
    const nextDate = followNow ? today : date;
    const nextT = followNow ? nowTimeInTz(nextObserver.timezone, now) : time;
    setTodayIso(today);
    setDate(nextDate);
    setTime(nextT);
    await compute(view, nextDate, nextObserver, nextT, muhurtaQuery, followNow ? now : undefined);
  }

  function requestLocation() {
    if (!("geolocation" in navigator)) {
      setError("Geolocation is not supported in this browser.");
      return;
    }
    const id = ++requestId.current;
    setBusy(true);
    setError(null);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const latitude = Number(pos.coords.latitude.toFixed(6));
        const longitude = Number(pos.coords.longitude.toFixed(6));
        const nextObserver: Observer = { ...observer, latitude, longitude };
        let addressUnavailable = false;
        try {
          const result = await postJson<ReverseResponse>("/api/location/reverse", { latitude, longitude });
          if (id !== requestId.current) return;
          setPlaceLabel(result.label);
          setAddress(result.search_query);
        } catch {
          if (id !== requestId.current) return;
          addressUnavailable = true;
          setPlaceLabel(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
          setAddress(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
        }
        setSettingsOpen(false);
        const pending = applyObserverAndRecompute(nextObserver);
        if (addressUnavailable) {
          setError((current) => current ?? "Using coordinates because the address was unavailable.");
        }
        await pending;
      },
      () => {
        if (id !== requestId.current) return;
        setBusy(false);
        setError("Could not get your location. Check location permissions or search by name.");
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  async function searchAddress() {
    if (!address.trim()) {
      void compute();
      return;
    }
    const id = ++requestId.current;
    setBusy(true);
    setError(null);
    let result: GeocodeResponse;
    try {
      result = await postJson<GeocodeResponse>("/api/location/geocode", { query: address.trim() });
    } catch {
      if (id !== requestId.current) return;
      setError("Address lookup failed.");
      setBusy(false);
      return;
    }
    if (id !== requestId.current) return;
    const hit = result.hits[0];
    if (!hit) {
      setError("No address match found. Try a simpler place name.");
      setBusy(false);
      return;
    }
    setPlaceLabel(hit.label);
    setSettingsOpen(false);
    const nextObserver: Observer = {
      ...observer,
      latitude: hit.latitude,
      longitude: hit.longitude
    };
    await applyObserverAndRecompute(nextObserver);
  }

  const monthIndex = useMemo(() => {
    const out = new Map<string, MonthResponse["days"][number]>();
    if (month) {
      for (const day of month.days) out.set(day.date, day);
    }
    return out;
  }, [month]);

  const weekDays = useMemo(() => {
    if (!month) return [] as Array<MonthResponse["days"][number] | null>;
    const monday = isoWeekStart(date);
    return Array.from({ length: 7 }, (_, i) => {
      const iso = addDaysIso(monday, i);
      return monthIndex.get(iso) ?? null;
    });
  }, [date, month, monthIndex]);

  /** Format a YYYY-MM-DD as a Date pinned to UTC noon — safe for `toLocaleString`
   * because we then read year/month/day-of-month from the same instant; we never
   * cross a date boundary because we're only formatting calendar fields. */
  function dateForDisplay(iso: string): Date {
    const { y, m, d } = parseIso(iso);
    return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  }

  const heading = useMemo(() => {
    const fmt = (iso: string, opts: Intl.DateTimeFormatOptions) =>
      dateForDisplay(iso).toLocaleString(language, { ...opts, timeZone: "UTC" });
    if (view === "auspicious") {
      return {
        title: t("Auspicious times"),
        sub: t("Tamil / South Indian preset · describe your event below")
      };
    }
    if (view === "horoscope") {
      return {
        title: t("Horoscope"),
        sub: t("South Indian natal chart via MCP")
      };
    }
    if (view === "day") {
      return {
        title: fmt(date, { weekday: "long", day: "numeric", month: "long", year: "numeric" }),
        sub: t("Daily Panchang")
      };
    }
    if (view === "week") {
      const monday = isoWeekStart(date);
      const sunday = addDaysIso(monday, 6);
      const startMonth = isoMonth(monday);
      const endMonth = isoMonth(sunday);
      const span = sameMonth(startMonth, endMonth)
        ? `${fmt(monday, { day: "numeric" })} – ${fmt(sunday, { day: "numeric", month: "long", year: "numeric" })}`
        : `${fmt(monday, { day: "numeric", month: "short" })} – ${fmt(sunday, { day: "numeric", month: "short", year: "numeric" })}`;
      return { title: span, sub: t("Week") };
    }
    return {
      title: fmt(date, { month: "long", year: "numeric" }),
      sub: t("Month")
    };
  }, [date, view, language, t]);

  const isOnToday = date === todayIso;
  const previous = t(view === "month" ? "Previous month" : view === "week" ? "Previous week"
    : view === "auspicious" ? "Shift search window earlier" : "Previous day");
  const next = t(view === "month" ? "Next month" : view === "week" ? "Next week"
    : view === "auspicious" ? "Shift search window later" : "Next day");

  return (
    <main className="app-shell">
      <header className={`appbar${phone && settingsOpen ? " expanded" : ""}`}>
        <div className="appbar-inner">
          {phone ? (
            <button type="button" className="place-toggle" ref={placeToggle}
              aria-expanded={settingsOpen} aria-controls="place-search place-settings"
              onClick={() => setSettingsOpen(!settingsOpen)}>
              <span className="place-name">{placeLabel}</span>
              <span className="place-zone">{observer.timezone}</span>
              <span aria-hidden>{settingsOpen ? "−" : "⌄"}</span>
            </button>
          ) : <div className="brand-stack">
            <span className="brand">{t("Panchang")}</span>
            <span className="brand-sub">{t("Vedic Almanac")}</span>
          </div>}
          <form id="place-search" className="locator" onSubmit={submit} role="search"
            hidden={phone && !settingsOpen} aria-label={t("Location search")}>
            <span className="locator-glyph" aria-hidden>⌕</span>
            <input
              value={address}
              placeholder={t("Search city, temple, or address")}
              onChange={(e) => setAddress(e.target.value)}
              aria-label={t("Location")}
              autoComplete="off"
              spellCheck={false}
            />
            <button
              type="button"
              className="locator-icon-btn"
              title={t("Use current location")}
              aria-label={t("Use current location")}
              onClick={requestLocation}
              disabled={busy}
            >
              ⌖
            </button>
            <button type="submit" className="pri" disabled={busy}>
              {busy ? "…" : t("Search")}
            </button>
          </form>
          <div className="appbar-actions">
            {!phone && <div className="place-stack" title={`${placeLabel} · ${observer.timezone}`}>
              <span className="place-name">{placeLabel}</span>
              <span className="place-meta">
                <LocalClock timezone={observer.timezone} />
                <span className="place-tz">{observer.timezone}</span>
              </span>
              <span className="place-coords">
                {observer.latitude.toFixed(3)}°, {observer.longitude.toFixed(3)}°
              </span>
            </div>}
            <LanguagePicker />
            <ThemeToggle />
          </div>
        </div>
        <div id="place-settings" className="advanced-bar" hidden={phone && !settingsOpen}>
          <details className="advanced">
            <summary>{t("Calculation settings")}</summary>
            <div className="grid">
              <label>
                {t("Timezone")}
                <select
                  value={observer.timezone}
                  onChange={(e) => {
                    const timezone = e.target.value;
                    if (zones.includes(timezone)) void applyObserverAndRecompute({ ...observer, timezone });
                  }}
                >
                  {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
                </select>
              </label>
              <label>
                {t("Latitude")}
                <input
                  type="number"
                  step="0.000001"
                  value={observer.latitude}
                  onChange={(e) => setObserver({ ...observer, latitude: Number(e.target.value) })}
                  onBlur={() => void applyObserverAndRecompute(observer)}
                />
              </label>
              <label>
                {t("Longitude")}
                <input
                  type="number"
                  step="0.000001"
                  value={observer.longitude}
                  onChange={(e) => setObserver({ ...observer, longitude: Number(e.target.value) })}
                  onBlur={() => void applyObserverAndRecompute(observer)}
                />
              </label>
              <label>
                {t("Engine")}
                <select
                  value={observer.engine}
                  onChange={(e) => void applyObserverAndRecompute({ ...observer, engine: e.target.value as Observer["engine"] })}
                >
                  <option value="meeus">{term("Meeus")}</option>
                  <option value="surya_mean">{term("Surya mean")}</option>
                </select>
              </label>
              <label>
                {t("Ayanamsha")}
                <select
                  value={observer.ayanamsha}
                  onChange={(e) =>
                    void applyObserverAndRecompute({ ...observer, ayanamsha: e.target.value as Observer["ayanamsha"] })
                  }
                >
                  <option value="lahiri">{term("Lahiri")}</option>
                  <option value="lahiri_alt_stub">{term("Lahiri alt stub")}</option>
                  <option value="raman">{term("Raman")}</option>
                </select>
              </label>
            </div>
          </details>
        </div>
      </header>

      <div className="app-main">
      {phone ? (
        <section className="phone-nav">
          {inCalendar ? <>
            <nav className="seg" aria-label={t("Calendar views")}>
              {(["day", "week", "month"] as const).map((v) => (
                <button key={v} type="button" aria-pressed={view === v}
                  ref={v === "day" ? dayTab : undefined} onClick={() => v !== view && switchView(v)}>
                  {t(viewLabels[v])}
                </button>
              ))}
            </nav>
            <div className="phone-date">
              <button aria-label={previous} onClick={goPrev}>‹</button>
              <h1>{heading.title}</h1>
              <button aria-label={next} onClick={goNext}>›</button>
            </div>
            {!isOnToday && <button onClick={goToday}>{t("Today")}</button>}
            {view === "month" && (
              <button className="list-toggle" onClick={() => setMonthList(!monthList)}>
                {t(monthList ? "Grid" : "List")}
              </button>
            )}
          </> : <h1>{heading.title}</h1>}
        </section>
      ) : (
      <section className="subbar">
        <div className="subbar-nav" aria-label={t("Date navigation")}>
          <button
            type="button"
            className="nav-btn"
            onClick={goPrev}
            title={previous}
            aria-label={previous}
          >
            ‹
          </button>
          <button
            type="button"
            className={`nav-btn today-btn${isOnToday ? " active" : ""}`}
            onClick={goToday}
            title={t("Jump to today")}
          >
            {t("Today")}
          </button>
          <button
            type="button"
            className="nav-btn"
            onClick={goNext}
            title={next}
            aria-label={next}
          >
            ›
          </button>
        </div>
        <h1 className="month-label">
          <span>{heading.title}</span>
          <span className="month-sub">{heading.sub}</span>
        </h1>
        <nav className="seg" role="tablist" aria-label={t("Calendar views")}>
          {(["month", "week", "day", "auspicious", "horoscope"] as View[]).map((v) => (
            <button
              key={v}
              role="tab"
              ref={v === "day" ? dayTab : undefined}
              aria-selected={view === v}
              tabIndex={view === v ? 0 : -1}
              onClick={() => switchView(v)}
            >
              {t(viewLabels[v])}
            </button>
          ))}
        </nav>
      </section>
      )}

      {error && (
        <div className="error" role="alert">
          {t(error)}
        </div>
      )}

      {((view === "month" && (!phone || monthList)) || view === "week") && (
        <Legend month={phone || view === "month"} />
      )}
      <div className="view-fade view-area">
        {view === "month" && (
          <MonthGrid month={month} anchorDate={date} todayIso={todayIso} busy={busy}
            compact={phone && !monthList} onSelect={setDate} onOpenDay={openDay} />
        )}
        {view === "week" && (
          <WeekStrip days={weekDays} todayIso={todayIso} busy={busy}
            anchorDate={date} onOpenDay={phone ? openDay : undefined} />
        )}
        {view === "day" && (
          <DailyView
            panchangDay={panchangDay}
            snapshot={snapshot}
            dayDetailNotice={dayDetailNotice}
            dayDetailDegraded={dayDetailNotice !== null}
            date={date}
            time={time}
            timezone={observer.timezone}
            live={liveTime && date === todayIso}
            onDateChange={(nextDate) => {
              if (!nextDate) return;
              setDate(nextDate);
              void compute("day", nextDate);
            }}
            onTimeChange={(t) => {
              if (!t) return;
              if (t.length === 5) t += ":00";
              /* Manually scrubbing the time freezes auto-update so the user
                 stays in control; "Now" puts us back into live mode. */
              setTime(t);
              setLiveTime(false);
              void compute("day", date, observer, t);
            }}
            onSyncNow={goToday}
            onPrevious={goPrev}
            onNext={goNext}
            onCompute={() => liveTime && date === todayIso ? goToday() : void compute("day")}
            busy={busy}
          />
        )}
        {/* Preserve drafts and computed charts in memory across phone destinations. */}
        <div hidden={view !== "auspicious"}>
          <AuspiciousView
            submittedQuery={muhurtaQuery}
            anchorDate={date}
            observer={observer}
            result={muhurta}
            busy={busy}
            notice={muhurtaNotice}
            onSearch={runMuhurtaSearch}
            onAnchorDateChange={(iso) => {
              if (!iso) return;
              setDate(iso);
              void compute("auspicious", iso);
            }}
          />
        </div>
        <div hidden={view !== "horoscope"}>
          <HoroscopeView observer={observer} placeLabel={placeLabel} />
        </div>
      </div>
      </div>
      {phone && (
        <nav className="phone-dock" aria-label={t("Calendar views")}>
          {([calendarView, "auspicious", "horoscope"] as const).map((v, i) => (
            <button key={i} type="button" aria-current={view === v ? "page" : undefined}
              onClick={() => view === v ? window.scrollTo({ top: 0 }) : switchView(v)}>
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                {i === 0 && <><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v4m10-4v4M3 10h18m-13 5h3" /></>}
                {i === 1 && <><circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" /></>}
                {i === 2 && <><rect x="3" y="3" width="18" height="18" rx="1" /><path d="M3 9h18M3 15h18M9 3v18m6-18v18" /></>}
              </svg>
              {t(i === 0 ? "Panchang" : viewLabels[v])}
            </button>
          ))}
        </nav>
      )}
    </main>
  );
}

/* ============================================================
   Live local clock — instrument-grade detail in the appbar.
   Updates once per second, formatted in observer.timezone.
   Hidden until first effect runs to avoid hydration mismatch.
   ============================================================ */
function LocalClock({ timezone }: { timezone: string }) {
  const { t } = useLanguage();
  const hydrated = useHydrated();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const fmt = useMemo(
    () =>
      new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      }),
    [timezone]
  );
  if (!hydrated) return <span className="local-clock" aria-hidden>--:--:--</span>;
  return (
    <span className="local-clock" aria-label={`${t("Local time")} · ${timezone}`}>
      {fmt.format(now)}
    </span>
  );
}

/* ============================================================
   Theme toggle — light / dark.
   The actual data-theme attribute is set pre-hydration by an inline
   script in layout.tsx to prevent a flash; this component just
   reflects + toggles it.
   ============================================================ */
function ThemeToggle() {
  const { t } = useLanguage();
  const hydrated = useHydrated();
  const [selected, setTheme] = useState<"light" | "dark" | null>(null);
  const theme = selected ?? (hydrated ? document.documentElement.dataset.theme ?? "light" : null);
  function toggle() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch {
      // localStorage may be blocked (Safari private mode, etc.) — non-fatal.
    }
    setTheme(next);
  }
  if (!theme) {
    // Render placeholder with the same dimensions to avoid layout shift.
    return <span className="theme-toggle" aria-hidden style={{ visibility: "hidden" }} />;
  }
  const isDark = theme === "dark";
  const label = t(isDark ? "Switch to light mode" : "Switch to dark mode");
  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={toggle}
      title={label}
      aria-label={label}
    >
      {isDark ? "☀" : "☾"}
    </button>
  );
}

function Legend({ month }: { month: boolean }) {
  const { t } = useLanguage();
  return (
    <div className="tx-legend">
      <span className="legend-item">
        <span className="legend-pill tithi">{TITHI_GLYPH} {t("Tithi")}</span>
      </span>
      <span className="legend-item">
        <span className="legend-pill nakshatra">{NAKSHATRA_GLYPH} {t("Nakshatra")}</span>
      </span>
      {month ? (
        <span className="month-hint">{t("Times show when the next period starts. Select a day for details.")}</span>
      ) : (
        <>
          <span className="sep" />
          <span className="legend-item">
            <span className="marker start" /> {t("starts")}
          </span>
          <span className="legend-item">
            <span className="marker end" /> {t("ends")}
          </span>
        </>
      )}
    </div>
  );
}

function MonthGrid({
  month,
  anchorDate,
  todayIso,
  busy,
  compact,
  onSelect,
  onOpenDay
}: {
  month: MonthResponse | null;
  anchorDate: string;
  todayIso: string;
  busy: boolean;
  compact: boolean;
  onSelect: (iso: string) => void;
  onOpenDay: (iso: string) => void;
}) {
  const { t, language, formatDateLong } = useLanguage();
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(language, { weekday: compact ? "narrow" : "short", timeZone: "UTC" });
    // Jan 1, 2024 was a Monday, the first column in every language.
    return Array.from({ length: 7 }, (_, i) => fmt.format(Date.UTC(2024, 0, 1 + i)));
  }, [language, compact]);
  /* When the underlying month payload was merged from two months (week-straddle),
     anchor metadata reflects the month containing the *anchor date*. We render
     only the days belonging to that anchor month here. */
  const visibleDays = useMemo(() => {
    if (!month) return [] as MonthResponse["days"];
    return month.days.filter((d) => {
      const im = isoMonth(d.date);
      return im.year === month.year && im.month === month.month;
    });
  }, [month]);
  const cells = useMemo(
    () => (month && visibleDays.length > 0 ? buildMonthCells(visibleDays) : []),
    [month, visibleDays]
  );

  if (!month) {
    return <EmptyState text={t(busy ? "Loading month…" : "Compute the month to fill the calendar.")} />;
  }

  if (compact) {
    const selected = visibleDays.find((d) => d.date === anchorDate);
    return (
      <section className="month-picker" aria-busy={busy}>
        <div className="picker-grid">
          {weekdays.map((d, i) => <span key={i} aria-hidden>{d}</span>)}
          {cells.map((day, i) => day ? (
            <button key={day.date} type="button" aria-label={formatDateLong(day.date)}
              aria-pressed={day.date === anchorDate} aria-current={day.date === todayIso ? "date" : undefined}
              onClick={() => onSelect(day.date)}>
              {parseIso(day.date).d}
            </button>
          ) : <span key={i} aria-hidden />)}
        </div>
        {selected && (
          <div className="date-preview" aria-live="polite">
            <button type="button" onClick={() => onOpenDay(selected.date)}>
              <strong>{formatDateLong(selected.date)}</strong>
              <span>{t("Open day")} ›</span>
            </button>
            <MonthPeriod labelled kind="tithi" leader={selected.tithi_leader} intervals={selected.tithi_intervals} />
            <MonthPeriod labelled kind="nakshatra" leader={selected.nakshatra_leader} intervals={selected.nakshatra_intervals} />
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="calendar" aria-busy={busy}>
      <div className="weekday-row" aria-hidden>
        {weekdays.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div className="month-grid">
        {cells.map((cell, idx) =>
          cell ? (
            <DayCell
              key={cell.date}
              day={cell}
              isAnchor={cell.date === anchorDate}
              isToday={cell.date === todayIso}
              onOpenDay={onOpenDay}
            />
          ) : (
            <div key={`pad-${idx}`} className="day-cell pad" aria-hidden />
          )
        )}
      </div>
    </section>
  );
}

function buildMonthCells(days: MonthResponse["days"]): Array<MonthResponse["days"][number] | null> {
  if (days.length === 0) return [];
  const leading = isoWeekday(days[0].date);
  const trailingWd = isoWeekday(days[days.length - 1].date);
  const trailing = 6 - trailingWd;
  return [
    ...Array<null>(leading).fill(null),
    ...days,
    ...Array<null>(trailing).fill(null)
  ];
}

function DayCell({
  day,
  isAnchor,
  isToday,
  onOpenDay
}: {
  day: MonthResponse["days"][number];
  isAnchor: boolean;
  isToday: boolean;
  onOpenDay: (iso: string) => void;
}) {
  const { t, language, formatDateLong } = useLanguage();
  const dt = new Date(`${day.date}T00:00:00Z`);
  const cellNumber = dt.getUTCDate();
  const weekday = dt.toLocaleString(language, { weekday: "short", timeZone: "UTC" });
  const isWeekend = dt.getUTCDay() === 0 || dt.getUTCDay() === 6;
  return (
    <article
      className={[
        "day-cell",
        isToday ? "today" : "",
        isAnchor && !isToday ? "anchor" : "",
        isWeekend ? "weekend" : ""
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={day.date}
    >
      <button
        type="button"
        className="day-open"
        aria-current={isToday ? "date" : undefined}
        onClick={() => onOpenDay(day.date)}
      >
        <span className="day-head" aria-hidden>
          <span className="day-num">{cellNumber}</span>
          <span className="day-weekday">{weekday}</span>
          {isToday && <span className="today-label">{t("Today")}</span>}
        </span>
        <span className="sr-only">{formatDateLong(day.date)}</span>
        <MonthPeriod kind="tithi" leader={day.tithi_leader} intervals={day.tithi_intervals} />
        <MonthPeriod kind="nakshatra" leader={day.nakshatra_leader} intervals={day.nakshatra_intervals} />
      </button>
    </article>
  );
}

// The first interval is active at midnight. Each following interval starts
// exactly when its predecessor ends, so a boundary needs only one label.
function MonthPeriod({ kind, leader, intervals, labelled = false }: {
  kind: AngaKind;
  labelled?: boolean;
  leader?: string | null;
  intervals: MonthResponse["days"][number]["tithi_intervals"];
}) {
  const { t, term } = useLanguage();
  const first = intervals[0]?.name ?? leader;
  return (
    <span className={`month-period ${kind}`}>
      <span className="period-leader">
        <span className="glyph" aria-hidden>{kind === "tithi" ? tithiGlyph(first) : NAKSHATRA_GLYPH}</span>
        <span className={labelled ? "muted-inline" : "sr-only"}>{t(kind === "tithi" ? "Tithi" : "Nakshatra")}: </span>
        <span className="name">{term(first ?? "—")}</span>
      </span>
      {intervals.slice(1).map((next) => {
        const time = timeOnly(next.start_local);
        return (
          <span className="period-change" key={next.start_jd_ut}>
            <span className="change-time">
              <time dateTime={next.start_local} title={time}>{time.slice(0, 5)}</time>
              <span className="change-arrow" aria-hidden>→</span>
            </span>
            <span className="sr-only">{t("starts")}: </span>
            <span className="name">{term(next.name)}</span>
          </span>
        );
      })}
    </span>
  );
}

function WeekStrip({
  days,
  todayIso,
  busy,
  anchorDate,
  onOpenDay
}: {
  days: Array<MonthResponse["days"][number] | null>;
  todayIso: string;
  busy: boolean;
  anchorDate: string;
  onOpenDay?: (iso: string) => void;
}) {
  const { t } = useLanguage();
  if (days.length === 0) {
    return <EmptyState text={t(busy ? "Loading week…" : "Compute the current month to view the week.")} />;
  }
  if (onOpenDay) {
    return (
      <section className="calendar" aria-busy={busy}>
        <div className="month-grid">
          {days.map((day) => day && (
            <DayCell key={day.date} day={day} isAnchor={day.date === anchorDate}
              isToday={day.date === todayIso} onOpenDay={onOpenDay} />
          ))}
        </div>
      </section>
    );
  }
  return (
    <section className="week-agenda" aria-busy={busy}>
      {days.map((day, idx) =>
        day ? (
          <WeekRow key={day.date} day={day} isToday={day.date === todayIso} />
        ) : (
          <article key={`pad-${idx}`} className="week-row pad" aria-hidden>
            <div className="week-row-head" />
            <div className="week-row-body" />
          </article>
        )
      )}
    </section>
  );
}

function WeekRow({ day, isToday }: { day: MonthResponse["days"][number]; isToday: boolean }) {
  const { t, term, language } = useLanguage();
  const dt = new Date(`${day.date}T00:00:00Z`);
  const isWeekend = dt.getUTCDay() === 0 || dt.getUTCDay() === 6;
  const events = transitionEventsForDate(day);
  return (
    <article
      className={["week-row", isToday ? "today" : "", isWeekend ? "weekend" : ""]
        .filter(Boolean)
        .join(" ")}
      aria-label={day.date}
    >
      <header className="week-row-head">
        <span className="week-row-weekday">{dt.toLocaleString(language, { weekday: "short", timeZone: "UTC" })}</span>
        <span className="week-row-date">{dt.getUTCDate()}</span>
        <span className="week-row-month">{dt.toLocaleString(language, { month: "short", timeZone: "UTC" })}</span>
      </header>
      <div className="week-row-body">
        <div className="week-row-leaders">
          <span className="lead tithi">
            <span className="glyph" aria-hidden>{tithiGlyph(day.tithi_leader)}</span>
            <span className="name">{term(day.tithi_leader ?? "—")}</span>
          </span>
          <span className="lead nakshatra">
            <span className="glyph" aria-hidden>{NAKSHATRA_GLYPH}</span>
            <span className="name">{term(day.nakshatra_leader ?? "—")}</span>
          </span>
        </div>
        {events.length > 0 ? (
          <ul className="week-row-events">
            {events.map((event, idx) => (
              <li
                key={`${event.kind}-${event.action}-${event.timeLocal}-${idx}`}
                className={`week-event ${event.kind} ${event.action}`}
              >
                <span className="glyph" aria-hidden>
                  {event.kind === "tithi" ? tithiGlyph(event.name) : NAKSHATRA_GLYPH}
                </span>
                <span className="name">
                  {term(event.name)}
                  {event.pada ? <span className="pada">·{event.pada}</span> : null}
                </span>
                <span className={`time ${event.action === "starts" ? "start" : "end"}`}>
                  <span className="marker" aria-label={t(event.action)} role="img" />
                  {timeOnly(event.timeLocal)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="no-tx">{t("No transitions on this day.")}</p>
        )}
      </div>
    </article>
  );
}

function transitionEventsForDate(day: MonthResponse["days"][number]): TransitionEvent[] {
  const events: TransitionEvent[] = [];
  const seen = new Set<string>();
  function pushFrom(intervals: MonthResponse["days"][number]["tithi_intervals"], kind: AngaKind) {
    for (const it of intervals) {
      if (localDate(it.start_local) === day.date) {
        const key = `${kind}|s|${it.name}|${it.start_local}|${it.pada ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          events.push({ name: it.name, kind, action: "starts", timeLocal: it.start_local, jd: it.start_jd_ut, pada: it.pada });
        }
      }
      if (localDate(it.end_local) === day.date) {
        const key = `${kind}|e|${it.name}|${it.end_local}|${it.pada ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          events.push({ name: it.name, kind, action: "ends", timeLocal: it.end_local, jd: it.end_jd_ut, pada: it.pada });
        }
      }
    }
  }
  pushFrom(day.tithi_intervals, "tithi");
  pushFrom(day.nakshatra_intervals, "nakshatra");
  // API timestamps include offsets. The repeated hour is not ordered by wall time.
  events.sort((a, b) => a.jd - b.jd);
  return events;
}

function localDate(value: string): string {
  return value.slice(0, 10);
}

function DailyView({
  panchangDay,
  snapshot,
  dayDetailNotice,
  dayDetailDegraded,
  date,
  time,
  timezone,
  live,
  onDateChange,
  onTimeChange,
  onSyncNow,
  onPrevious,
  onNext,
  onCompute,
  busy
}: {
  panchangDay: PanchangDayResponse | null;
  snapshot: SnapshotResponse | null;
  dayDetailNotice: DayDetailNotice | null;
  dayDetailDegraded: boolean;
  date: string;
  time: string;
  timezone: string;
  live: boolean;
  onDateChange: (date: string) => void;
  onTimeChange: (time: string) => void;
  onSyncNow: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onCompute: () => void;
  busy: boolean;
}) {
  const { t, term, language } = useLanguage();
  if (!panchangDay || !snapshot) {
    return (
      <section className="daily">
        <DailyNav
          date={date}
          time={time}
          live={live}
          onDateChange={onDateChange}
          onTimeChange={onTimeChange}
          onSyncNow={onSyncNow}
          onPrevious={onPrevious}
          onNext={onNext}
          onCompute={onCompute}
          busy={busy}
        />
        <EmptyState text={t(busy ? "Loading day…" : "Pick a day to see full Panchang details.")} />
      </section>
    );
  }
  const horaList = panchangDay.hora.length > 0 ? panchangDay.hora : snapshot.hora;
  const dayHoras = horaList.filter((h) => h.is_daytime);
  const nightHoras = horaList.filter((h) => !h.is_daytime);
  const karanaRange =
    snapshot.karana_start_local && snapshot.karana_end_local
      ? `${timeOnly(snapshot.karana_start_local)} – ${timeOnly(snapshot.karana_end_local)}`
      : null;
  const sunrise = panchangDay.sunrise_local ? timeOnly(panchangDay.sunrise_local) : jdToLocalTime(snapshot.sunrise_jd_ut, timezone);
  const sunset = panchangDay.sunset_local ? timeOnly(panchangDay.sunset_local) : jdToLocalTime(snapshot.sunset_jd_ut, timezone);
  const transitions = transitionEventsForDate({
    date: panchangDay.date,
    tithi_intervals: panchangDay.tithi_intervals,
    nakshatra_intervals: panchangDay.nakshatra_intervals
  });
  const tamil = panchangDay.tamil_calendar;
  return (
    <section className="daily" aria-busy={busy}>
      <DailyNav
        date={date}
        time={time}
        live={live}
        onDateChange={onDateChange}
        onTimeChange={onTimeChange}
        onSyncNow={onSyncNow}
        onPrevious={onPrevious}
        onNext={onNext}
        onCompute={onCompute}
        busy={busy}
      />
      {dayDetailNotice ? (
        <aside className="day-detail-notice" role="status">
          <strong className="day-detail-notice-title">{t(dayDetailNotice.title)}</strong>
          <p className="day-detail-notice-body">{t(dayDetailNotice.body)}</p>
        </aside>
      ) : null}
      <div className="daily-grid">
        <article className="daily-card panchang-card daily-card--full">
          <h2>{t("Panchang")}</h2>
          <div className="anga-grid">
            <div className="anga-tile">
              <span className="anga-label">{t("Tithi")}</span>
              <span className="anga-name">{term(snapshot.angas.tithi_name)}</span>
              <span className="anga-meta">
                {translatePaksha(language, snapshot.angas.paksha)} · {snapshot.angas.paksha_day}
              </span>
            </div>
            <div className="anga-tile">
              <span className="anga-label">{t("Nakshatra")}</span>
              <span className="anga-name">{term(snapshot.angas.nakshatra_name)}</span>
              <span className="anga-meta">
                {language === "en" && `${snapshot.angas.nakshatra_name_tamil} · `}
                {t("pada")} {snapshot.angas.nakshatra_pada}
              </span>
            </div>
            <div className="anga-tile">
              <span className="anga-label">{t("Yoga")}</span>
              <span className="anga-name">{term(snapshot.angas.yoga_name)}</span>
            </div>
            <div className="anga-tile">
              <span className="anga-label">{t("Karana")}</span>
              <span className="anga-name">{term(snapshot.angas.karana_name)}</span>
              {karanaRange ? <span className="anga-meta">{karanaRange}</span> : null}
            </div>
            <div className="anga-tile">
              <span className="anga-label">{t("Rashi")}</span>
              <span className="anga-name">{term("Sun")} · {term(snapshot.angas.sun_rashi_name)}</span>
              <span className="anga-name">{term("Moon")} · {term(snapshot.angas.moon_rashi_name)}</span>
            </div>
            {(sunrise || sunset) && (
              <div className="anga-tile">
                <span className="anga-label">{term("Sun")}</span>
                <span className="anga-name sun-time" title={t("Sunrise")}>
                  <span className="sun-glyph" aria-hidden>↑</span> {sunrise ?? "—"}
                </span>
                <span className="anga-name sun-time" title={t("Sunset")}>
                  <span className="sun-glyph" aria-hidden>↓</span> {sunset ?? "—"}
                </span>
              </div>
            )}
          </div>
          {snapshot.current_hora ? (
            <footer className="panchang-footer">
              <span className="anga-label">{t("Hora now")}</span>
              <span className="footer-value">
                <strong>{term(snapshot.current_hora.ruler)}</strong>
                <span className="footer-time">
                  {timeOnly(snapshot.current_hora.start_local)} – {timeOnly(snapshot.current_hora.end_local)}
                </span>
              </span>
            </footer>
          ) : null}
          <section className="panchang-transitions" aria-label={t("Tithi and Nakshatra transitions")}>
            <header className="panchang-section-head">
              <span className="anga-label">{t("Transitions")}</span>
              <span className="panchang-section-sub">{t("Tithi · Nakshatra start / end (local time)")}</span>
            </header>
            {transitions.length === 0 ? (
              <p className="muted">{t("No transitions on this day.")}</p>
            ) : (
              <ol className="timeline">
                {transitions.map((tx, idx) => (
                  <li
                    key={`${tx.kind}-${tx.action}-${tx.name}-${tx.timeLocal}-${idx}`}
                    className={`timeline-item ${tx.kind} ${tx.action}`}
                  >
                    <span className="time">
                      <span className={`marker ${tx.action === "starts" ? "start" : "end"}`} aria-hidden />
                      {timeOnly(tx.timeLocal)}
                    </span>
                    <span className="name">
                      <span className="glyph" aria-hidden>
                        {tx.kind === "tithi" ? tithiGlyph(tx.name) : NAKSHATRA_GLYPH}
                      </span>{" "}
                      <b>{term(tx.name)}</b>
                      <small className="action-badge">{t(tx.action)}</small>
                      {tx.pada ? <small>{t("pada")} {tx.pada}</small> : null}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </article>
        <article className="daily-card">
          <h2>{t("Tamil calendar")}</h2>
          {dayDetailDegraded ? (
            <p className="muted period-intro">{t("Requires the full day calculation.")}</p>
          ) : null}
          <dl className="tamil-dl">
            {language === "en" && <>
              <dt>{t("Weekday")}</dt>
              <dd>{tamil.weekday_name_tamil}</dd>
            </>}
            <dt>{t("Solar month")}</dt>
            <dd>{term(tamil.solar_month_name)}</dd>
            <dt>{t("Tamil year")}</dt>
            <dd>{term(tamil.tamil_year_name)}</dd>
            <dt>{t("Ayana · Ritu")}</dt>
            <dd>
              {term(tamil.ayana)} · {term(tamil.ritu)}
            </dd>
            <dt>{t("Vaara")}</dt>
            <dd>
              {term(panchangDay.vaara_civil_local)}
              {panchangDay.vaara_at_sunrise ? (
                <span className="muted-inline"> · {t("at sunrise")}: {term(panchangDay.vaara_at_sunrise)}</span>
              ) : null}
            </dd>
          </dl>
          {panchangDay.angas_at_sunrise ? (
            <p className="sunrise-angas muted">
              {t("Angas at sunrise")}: {term(panchangDay.angas_at_sunrise.tithi_name)}, {term(panchangDay.angas_at_sunrise.nakshatra_name)}{" "}
              · {t("pada")} {panchangDay.angas_at_sunrise.nakshatra_pada}
            </p>
          ) : null}
        </article>
        <article className="daily-card caution-card">
          <h2>{t("Day cautions")}</h2>
          <p className="muted period-intro">{t("Daytime Rahu Kalam, Yama Gandam, and Gulika Kalam (South Indian division).")}</p>
          <ul className="period-list">
            {panchangDay.inauspicious_periods.map((p) => (
              <li key={p.code} className={`period-row ${p.category}`}>
                <span className="period-name">{term(p.name)}</span>
                <span className="period-range">
                  {timeOnly(p.start_local)} – {timeOnly(p.end_local)}
                </span>
              </li>
            ))}
          </ul>
          {panchangDay.inauspicious_periods.length === 0 ? (
            <p className="muted">
              {t(dayDetailDegraded
                ? "Requires the full day calculation."
                : "Sunrise or sunset is unavailable for this place and date.")}
            </p>
          ) : null}
        </article>
        <article className="daily-card bless-card">
          <h2>{t("Auspicious daytime")}</h2>
          <ul className="period-list">
            {panchangDay.auspicious_periods.map((p) => (
              <li key={p.code} className={`period-row ${p.category}`}>
                <span className="period-name">{term(p.name)}</span>
                <span className="period-range">
                  {timeOnly(p.start_local)} – {timeOnly(p.end_local)}
                </span>
              </li>
            ))}
          </ul>
          {panchangDay.auspicious_periods.length === 0 ? (
            <p className="muted">
              {t(dayDetailDegraded ? "Requires the full day calculation." : "None for this date.")}
            </p>
          ) : null}
        </article>
      </div>
      <div className="hora-grid">
        <HoraCard title={t("Day horas")} subtitle={t("sunrise → sunset")} rows={dayHoras} />
        <HoraCard title={t("Night horas")} subtitle={t("sunset → next sunrise")} rows={nightHoras} />
      </div>
    </section>
  );
}

function DailyNav({
  date,
  time,
  live,
  onDateChange,
  onTimeChange,
  onSyncNow,
  onPrevious,
  onNext,
  onCompute,
  busy
}: {
  date: string;
  time: string;
  live: boolean;
  onDateChange: (date: string) => void;
  onTimeChange: (time: string) => void;
  onSyncNow: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onCompute: () => void;
  busy: boolean;
}) {
  const { t } = useLanguage();
  const phone = usePhoneLayout();
  const controls = (
    <div className="daily-nav">
      <button type="button" className="nav-btn" onClick={onPrevious} title={t("Previous day")} aria-label={t("Previous day")}>
        ‹
      </button>
      <label>
        {t("Day")}
        <input type="date" value={date} onChange={(e) => onDateChange(e.target.value)} />
      </label>
      <label className="snapshot-time">
        <span className="snapshot-time-label">
          {t("Snapshot time")}
          {live ? (
            <span className="live-badge" title={t("Auto-updating with the current time")}>{t("Live")}</span>
          ) : (
            <button
              type="button"
              className="now-btn"
              onClick={onSyncNow}
              title={t("Snap to the current time and resume live updates")}
            >
              {t("Now")}
            </button>
          )}
        </span>
        <input type="time" step="1" value={time} onChange={(e) => onTimeChange(e.target.value)} />
      </label>
      <button type="button" className="nav-btn" onClick={onNext} title={t("Next day")} aria-label={t("Next day")}>
        ›
      </button>
      <button type="button" className="pri" onClick={onCompute} disabled={busy}>
        {busy ? "…" : t("Refresh")}
      </button>
    </div>
  );
  if (!phone) return controls;
  return (
    <details className="phone-time">
      <summary>
        {t(live ? "Live" : "Snapshot time")} · <time>{time}</time>
      </summary>
      {controls}
    </details>
  );
}

function HoraCard({
  title,
  subtitle,
  rows
}: {
  title: string;
  subtitle: string;
  rows: SnapshotResponse["hora"];
}) {
  const { t, term } = useLanguage();
  return (
    <article className="hora-card">
      <h3>
        {title}
        <span className="hora-sub">{subtitle}</span>
      </h3>
      {rows.length > 0 ? (
        <ul className="hora-list">
          {rows.map((h) => (
            <li key={`${title}-${h.index}`}>
              <span className="idx">{String(h.index + 1).padStart(2, "0")}</span>
              <span className="ruler">{term(h.ruler)}</span>
              <span className="range">
                {timeOnly(h.start_local)} – {timeOnly(h.end_local)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">{t("Unavailable for this location/date.")}</p>
      )}
    </article>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <section className="empty">
      <span className="glyph" aria-hidden>
        ✧
      </span>
      <p>{text}</p>
    </section>
  );
}
