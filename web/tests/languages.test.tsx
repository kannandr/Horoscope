import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import { formatDateLong } from "../app/lib/api";
import { isLanguage, languages, messages, translator, type Language } from "../app/lib/messages";
import { DEFAULT_MUHURTA_QUERY, parseMuhurtaQuery } from "../app/lib/muhurtaParse";
import { translatePaksha, translateTerm } from "../app/lib/terms";
import Home from "../app/page";

const scripts = {
  en: /[A-Za-z]/, ta: /\p{Script=Tamil}/u, te: /\p{Script=Telugu}/u,
  ml: /\p{Script=Malayalam}/u, hi: /\p{Script=Devanagari}/u
};
const codes = Object.keys(languages) as Language[];

test("every translation uses the intended script and preserves the English placeholders", () => {
  const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const code of codes) {
    assert.ok(isLanguage(code));
    const t = translator(code);
    for (const key of Object.keys(messages) as (keyof typeof messages)[]) {
      assert.match(t(key), scripts[code], `${code}: ${key}`);
      assert.deepEqual(placeholders(t(key)), placeholders(key), `${code}: ${key}`);
    }
    for (const name of ["Purnima", "Uttara Bhadrapada", "Vrishchika", "Jupiter", "Wednesday",
      "Vaidhriti", "Vishti", "Rahu Kalam", "Margazhi", "Parabhava", "Kataka", "Rishabha"]) {
      assert.match(translateTerm(code, name), scripts[code]);
    }
    assert.equal(translateTerm(code, "Unknown"), "Unknown");
    assert.match(formatDateLong("2026-12-31", code), scripts[code]);
  }
  assert.equal(translatePaksha("ta", "shukla"), "வளர்பிறை");
  assert.notEqual(translateTerm("ta", "Shukla"), translatePaksha("ta", "shukla"));
  for (const invalid of [null, "fr", "toString", "__proto__"]) assert.equal(isLanguage(invalid), false);
});

test("localized examples, native digits and date ranges produce equivalent search inputs", () => {
  for (const code of codes) {
    const t = translator(code);
    const initial = parseMuhurtaQuery(t(DEFAULT_MUHURTA_QUERY), "2026-12-31", t);
    assert.equal(initial.date_end, "2027-01-06");
    assert.equal(initial.min_duration_minutes, 45);
    assert.match(initial.interpretation, scripts[code]);
    const example = parseMuhurtaQuery(t("Example: Next 10 days, at least 1 hour"), "2026-12-31");
    assert.equal(example.date_end, "2027-01-09");
    assert.equal(example.min_duration_minutes, 60);
  }
  for (const text of ["3 days 1 hour 30 min", "௩ நாட்கள் ௧ மணி ௩௦ நிமிடங்கள்",
    "౩ రోజులు ౧ గంట ౩౦ నిమిషాలు", "൩ ദിവസം ൧ മണിക്കൂർ ൩൦ മിനിറ്റ്", "३ दिन १ घंटा ३० मिनट"]) {
    const parsed = parseMuhurtaQuery(text, "2028-02-28");
    assert.equal(parsed.date_end, "2028-03-01", text);
    assert.equal(parsed.min_duration_minutes, 90, text);
    assert.equal(parsed.purpose_preset, "south_indian_tamil_general");
  }
  const explicit = parseMuhurtaQuery("२०२६-१२-०५ से २०२६-१२-०८", "2026-01-01");
  assert.deepEqual([explicit.date_start, explicit.date_end], ["2026-12-05", "2026-12-08"]);
  for (const [text, minutes] of [
    ["two and a half hours tomorrow", 150], ["3 and a half hrs", 210],
    ["one and a half hours", 90], ["half an hour", 30], ["2 hours 30 minutes", 150]
  ] as const) {
    assert.equal(parseMuhurtaQuery(text, "2026-12-19").min_duration_minutes, minutes, text);
  }
  const longRange = parseMuhurtaQuery("2027-02-01 to 2027-05-01", "2026-12-19");
  assert.equal(longRange.date_end, "2027-04-03");
  assert.match(longRange.interpretation, /2027-04-03/);
});

// Synthetic inputs and service responses; no credentials or network needed.
const body = {
  rashi_index: 1, rashi_name: "Mesha", nakshatra_name: "Rohini",
  nakshatra_pada: 2, sidereal_longitude_deg: 11.5, navamsa_part: 4
};
const grahas = Object.fromEntries(
  ["sun", "moon", "mars", "mercury", "jupiter", "venus", "saturn", "rahu", "ketu"].map((key) => [key, body])
);
const angas = {
  ...body, tithi_name: "Dashami", paksha: "shukla", paksha_day: 10, vaara: "Monday",
  nakshatra_name_tamil: "Rohini", yoga_name: "Shukla", karana_name: "Bava",
  sun_rashi_name: "Mesha", moon_rashi_name: "Karka"
};
const tamil = {
  solar_month_name: "Margazhi", tamil_year_name: "Parabhava", ayana: "Uttarayana",
  ritu: "Hemanta", weekday_name_tamil: "Thingal"
};
const span = { start_local: "2026-12-01T10:00:00", end_local: "2026-12-01T11:00:00" };
const chart = {
  lagna: body, grahas, extensions: { navamsa_d9: { lagna: body, grahas } },
  frame: { engine: "meeus", ayanamsha: "lahiri", ayanamsha_deg: 24 },
  tamil_calendar_hint: tamil, panchang_at_birth: angas,
  dasha_bhukti: {
    window: { as_of_local: span.start_local, as_of_jd_ut: 2461376, horizon_end_local: span.end_local, horizon_years_after_as_of: 20 },
    moon_at_birth: {
      nakshatra_name: "Rohini", balance_of_starting_mahadasha_at_birth_days: 100,
      starting_mahadasha_lord: "moon"
    },
    mahadashas: [{ ...span, start_jd_ut: 2461375, end_jd_ut: 2461377, lord: "moon", lord_display_en: "Moon", antardashas: [] }]
  }
};

test("switch languages across the five views without re-fetching, losing inputs or resetting charts", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const requests: string[] = [];
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
  globalThis.fetch = async (url, init) => {
    const input = JSON.parse(String(init?.body));
    requests.push(String(url));
    switch (url) {
      case "/api/panchang/month": {
        const { year, month } = input;
        const days = Array.from({ length: new Date(Date.UTC(year, month, 0)).getUTCDate() }, (_, i) => ({
          date: new Date(Date.UTC(year, month - 1, i + 1)).toISOString().slice(0, 10),
          tithi_leader: "Dashami", nakshatra_leader: "Rohini", tithi_intervals: [], nakshatra_intervals: []
        }));
        return Response.json({ year, month, days });
      }
      case "/api/panchang/snapshot": return Response.json({ angas, hora: [] });
      case "/api/panchang/day": return Response.json({
        date: input.date, vaara_civil_local: "Monday", tamil_calendar: tamil, tithi_intervals: [],
        nakshatra_intervals: [], hora: [], inauspicious_periods: [], auspicious_periods: []
      });
      case "/api/muhurta/search": return Response.json({ windows: [{
        ...span, label: "Strong candidate", duration_minutes: input.min_duration_minutes,
        score: 85, reasons: ["Favorable nakshatra: Rohini"], exclusions: ["Overlaps Rahu Kalam"]
      }] });
      case "/api/horoscope/basic": return Response.json({ ...chart, birth: input });
      default: throw new Error(`Unexpected request to ${url}`);
    }
  };

  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root = createRoot(container);
  const picker = () => container.querySelector<HTMLSelectElement>(".language-picker select")!;
  async function select(code: Language) {
    await act(async () => {
      picker().value = code;
      picker().dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.equal(document.documentElement.lang, code);
    assert.equal(picker().value, code);
    assert.equal(document.querySelector(".brand, .phone-dock button")?.textContent, translator(code)("Panchang"));
  }

  try {
    localStorage.setItem("panchang.language", "invalid");
    await act(async () => root.render(<Home />));
    assert.equal(picker().value, "en");
    assert.equal(picker().options.length, 5);
    // Native selects can ignore padding. The globe must reserve its own space.
    const style = document.createElement("style");
    style.textContent = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
    document.head.appendChild(style);
    const globe = container.querySelector(".language-picker > svg")!;
    assert.equal(globe.nextElementSibling, picker());
    assert.ok(!["absolute", "fixed"].includes(window.getComputedStyle(globe).position));
    assert.ok(parseFloat(window.getComputedStyle(globe.parentElement!).gap) > 0);
    const targets = [".day-cell .nakshatra .name", ".week-row .nakshatra .name",
      ".daily .anga-name", ".auspicious-reasons", ".graha-rashi"];
    for (const [index, selector] of targets.entries()) {
      if (index) await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index].click());
      if (index === 4) {
        const input = document.querySelector<HTMLInputElement>(".horoscope-form input[type=date]")!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "2001-04-03");
          input.dispatchEvent(new window.Event("input", { bubbles: true }));
        });
        await act(async () => document.querySelector<HTMLButtonElement>(".horoscope-submit")!.click());
      }
      const count = requests.length;
      for (const code of codes) {
        await select(code);
        const name = translateTerm(code, index === 2 ? "Dashami" : "Rohini");
        assert.ok(container.querySelector(selector)?.textContent?.includes(name), `${selector}: ${name}`);
        if (index === 4) {
          assert.equal(document.querySelector<HTMLInputElement>(".horoscope-form input[type=date]")!.value, "2001-04-03");
          assert.equal(container.querySelectorAll(".south-chart").length, 2);
          assert.match(container.querySelector(".dasha-lord")!.textContent!, scripts[code]);
        }
      }
      assert.equal(requests.length, count);
    }
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    await act(async () => dom.happyDOM.setViewport({ width: 390 }));
    assert.equal(container.querySelectorAll(".south-chart").length, 1);
    const chartRequests = requests.filter((url) => url.includes("horoscope")).length;
    await click(".chart-switch button:last-child");
    assert.equal(container.querySelectorAll(".placement-list dt").length, 10);
    for (const code of codes) {
      await select(code);
      assert.equal(container.querySelector(".south-chart-center strong")?.textContent, translator(code)("Navamsam / D9"));
      assert.equal(container.querySelector(".phone-dock [aria-current]")?.textContent, translator(code)("Horoscope"));
    }
    await click(".phone-dock button:nth-child(2)");
    assert.ok(container.querySelector(".auspicious-window-card details summary"));
    await click(".phone-dock button:first-child");
    await click(".phone-nav .seg button:first-child");
    assert.ok(container.querySelector(".phone-time:not([open])"));
    assert.ok(container.querySelector(".daily .panchang-card"));
    await click(".phone-dock button:last-child");
    assert.equal(container.querySelector<HTMLInputElement>(".horoscope-form input[type=date]")!.value, "2001-04-03");
    assert.equal(container.querySelector(".chart-switch button:last-child")?.getAttribute("aria-pressed"), "true");
    assert.equal(requests.filter((url) => url.includes("horoscope")).length, chartRequests);
    await act(async () => dom.happyDOM.setViewport({ width: 1200 }));
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<Home />));
    assert.equal(picker().value, "hi");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    await select("ta");
  } finally {
    await act(async () => root.unmount());
    await dom.happyDOM.close();
  }
});
