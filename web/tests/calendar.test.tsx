import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import { translateTerm } from "../app/lib/terms";
import Home from "../app/page";

const pacific = "America/Los_Angeles";
const chennai = { label: "Chennai", latitude: 13.08, longitude: 80.27, timezone: "Asia/Kolkata" };

async function mount(t: TestContext, fetcher: typeof fetch, width = 1024) {
  const dom = new Window({ url: "http://localhost/" });
  dom.happyDOM.setViewport({ width });
  Object.assign(globalThis, {
    window: dom, document: dom.document, localStorage: dom.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true, fetch: fetcher
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  t.after(async () => {
    await act(async () => root.unmount());
    await dom.happyDOM.close();
  });
  let tick: () => void;
  const interval = window.setInterval;
  window.setInterval = ((fn: () => void, ms: number) => {
    if (ms !== 30_000) return interval.call(window, fn, ms);
    tick = fn;
    return 9876;
  }) as typeof window.setInterval;
  await act(async () => root.render(<Home />));
  return {
    resize: (width: number) => act(async () => dom.happyDOM.setViewport({ width })),
    tick: () => act(async () => tick()),
    click: (selector: string) => act(async () => document.querySelector<HTMLElement>(selector)!.click()),
    zone: (value: string) => act(async () => {
      const select = document.querySelector<HTMLSelectElement>(".advanced select")!;
      select.value = value;
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    }),
    type: (selector: string, text: string) => act(async () => {
      const input = document.querySelector<HTMLInputElement>(selector)!;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    })
  };
}

test("the app zone controls today, midnight rollover, live settings, and the repeated hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-19T23:59:45-08:00") });
  const calls: Record<string, string>[] = [];
  const ui = await mount(t, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (String(url).endsWith("month")) return Response.json({ ...body, days: [] });
    return Response.json({ error: "snapshot recorded" }, { status: 400 });
  });
  assert.equal(calls[0].timezone, pacific);
  await ui.click('[role="tab"]:nth-child(3)');
  assert.equal(calls.at(-1)?.when_local, "2026-12-19T23:59:45-08:00");
  await act(async () => {
    const engine = document.querySelectorAll<HTMLSelectElement>(".advanced select")[1];
    engine.value = "surya_mean";
    engine.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  t.mock.timers.tick(30_000);
  await ui.tick();
  assert.equal(calls.at(-1)?.when_local, "2026-12-20T00:00:15-08:00");
  assert.equal(calls.at(-1)?.engine, "surya_mean");
  await ui.zone("Asia/Kolkata");
  assert.equal(calls.at(-1)?.when_local, "2026-12-20T13:30:15+05:30");
  await ui.zone("Asia/Kolkat");
  assert.ok(document.querySelector(".app-shell"));
  assert.equal(calls.at(-1)?.timezone, "Asia/Kolkata");
  t.mock.timers.setTime(Date.parse("2026-11-01T01:30:00-08:00"));
  await ui.zone(pacific);
  assert.equal(calls.at(-1)?.when_local, "2026-11-01T01:30:00-08:00");
});

test("a draft header is not a birth city; both location searches respect the selected zone", async (t) => {
  const charts: Record<string, unknown>[] = [];
  const ui = await mount(t, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("month")) return Response.json({ ...body, days: [] });
    if (String(url).endsWith("geocode")) {
      return Response.json({ hits: [body.query === "Chennai" ? chennai :
        { label: "London", latitude: 51.5, longitude: -0.12, timezone: "Europe/London" }] });
    }
    charts.push(body);
    return Response.json({ error: "chart recorded" }, { status: 400 });
  });
  await ui.type(".locator input", "Chennai");
  await ui.click('[role="tab"]:nth-child(5)');
  const birth = ".horoscope-place-field input";
  assert.match(document.querySelector<HTMLInputElement>(birth)!.value, /Livermore/);
  await ui.zone("UTC");
  await ui.click(".locator [type=submit]");
  assert.equal(document.querySelector<HTMLInputElement>(birth)!.value, "Chennai");
  await ui.click(".horoscope-submit");
  assert.equal(charts[0].latitude, chennai.latitude);
  assert.equal(charts[0].timezone, "UTC");
  await ui.type(birth, "London");
  await ui.click(".horoscope-submit");
  assert.equal(charts[1].longitude, -0.12);
  assert.equal(charts[1].timezone, "UTC");
});

test("older responses cannot replace a newer month's calendar", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-19T12:00:00-08:00") });
  const replies: (() => void)[] = [];
  const ui = await mount(t, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const date = `${body.year}-${String(body.month).padStart(2, "0")}-01`;
    return new Promise<Response>((resolve) => replies.push(() => resolve(Response.json({
      ...body, days: [{ date, tithi_intervals: [], nakshatra_intervals: [] }]
    }))));
  });
  await ui.click('[aria-label="Next month"]');
  await act(async () => replies[1]());
  await act(async () => replies[0]());
  assert.equal(document.querySelector(".month-grid article")?.getAttribute("aria-label"), "2027-01-01");
});

test("month groups each change once in all five languages and opens the selected date", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-19T12:00:00-08:00") });
  const date = "2026-12-01";
  const start = "2026-11-30T11:00:00-08:00";
  const end = "2026-12-02T09:24:10-08:00";
  const morning = `${date}T09:45:59-08:00`;
  const evening = `${date}T19:26:03-08:00`;
  const days = [{
    date, tithi_leader: "Ashtami", nakshatra_leader: "Purva Phalguni",
    tithi_intervals: [
      { name: "Ashtami", start_local: start, end_local: morning, start_jd_ut: 1 },
      { name: "Navami", start_local: morning, end_local: end, start_jd_ut: 2 }
    ],
    nakshatra_intervals: [
      { name: "Purva Phalguni", start_local: start, end_local: evening, start_jd_ut: 1 },
      { name: "Uttara Phalguni", start_local: evening, end_local: end, start_jd_ut: 3 }
    ]
  }, {
    date: "2026-12-02",
    tithi_intervals: [{ name: "Navami", start_local: morning, end_local: "2026-12-03T00:30:00-08:00" }],
    nakshatra_intervals: [
      { name: "Purva Bhadrapada", start_local: evening, start_jd_ut: 3 },
      { name: "Uttara Bhadrapada", start_local: "2026-12-02T00:15:00-08:00", start_jd_ut: 4 },
      { name: "Revati", start_local: "2026-12-02T23:42:00-08:00", start_jd_ut: 5 }
    ]
  }];
  const requests: Record<string, string>[] = [];
  const ui = await mount(t, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (String(url).endsWith("month")) return Response.json({ ...body, days });
    return Response.json({ error: "snapshot recorded" }, { status: 400 });
  });
  const [first, second] = document.querySelectorAll(".month-grid article");
  const times = (cell: Element) => Array.from(cell.querySelectorAll("time"), (node) => node.textContent);
  assert.deepEqual(times(second), ["00:15", "23:42"]);
  assert.equal(second.querySelectorAll(".tithi .name").length, 1);
  assert.equal(first.querySelector("time")?.dateTime, morning);
  assert.equal(first.querySelector("time")?.title, "09:45:59");
  for (const code of ["en", "ta", "te", "ml", "hi"] as const) {
    await act(async () => {
      const picker = document.querySelector<HTMLSelectElement>(".language-picker select")!;
      picker.value = code;
      picker.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.deepEqual(times(first), ["09:45", "19:26"]);
    assert.deepEqual(Array.from(first.querySelectorAll(".name"), (node) => node.textContent),
      ["Ashtami", "Navami", "Purva Phalguni", "Uttara Phalguni"].map((name) => translateTerm(code, name)));
  }
  assert.equal(requests.length, 1);
  await ui.click(".month-grid article button");
  assert.equal(requests.at(-1)?.when_local.slice(0, 10), date);
  assert.equal(requests.at(-1)?.timezone, pacific);
  assert.equal(document.activeElement, document.querySelector('[role="tab"][aria-selected="true"]'));
});

test("month switches from weekday columns to labelled dates without blank rows on small screens", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-19T12:00:00-08:00") });
  const ui = await mount(t, async (_, init) => Response.json({
    ...JSON.parse(String(init?.body)),
    days: [{ date: "2026-12-19", tithi_intervals: [], nakshatra_intervals: [] }]
  }));
  const styles = document.createElement("style");
  styles.textContent = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const display = (selector: string) => window.getComputedStyle(document.querySelector(selector)!).display;
  assert.ok(document.querySelector('.day-open[aria-current="date"]'));
  for (const width of [1024, 768, 375]) {
    await ui.resize(width);
    if (width === 375) {
      assert.equal(document.querySelector('.picker-grid [aria-current="date"]')?.textContent, "19");
      await ui.click(".list-toggle");
    }
    // happy-dom caches computed styles across viewport changes.
    document.head.appendChild(styles);
    const desktop = width === 1024;
    assert.equal(display(".weekday-row"), desktop ? "grid" : "none");
    assert.equal(display(".day-weekday"), desktop ? "none" : "block");
    assert.equal(display(".day-cell.pad"), desktop ? "grid" : "none");
    styles.remove();
  }
});

test("phones open the live day and preserve the selected zone through month previews and week navigation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-19T23:59:45-08:00") });
  const calls: Record<string, string>[] = [];
  const ui = await mount(t, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (String(url).endsWith("month")) {
      return Response.json({ ...body, days: Array.from({ length: 31 }, (_, i) => ({
        date: `2026-12-${String(i + 1).padStart(2, "0")}`,
        tithi_leader: "Dashami", nakshatra_leader: "Uttara Bhadrapada",
        tithi_intervals: [], nakshatra_intervals: []
      })) });
    }
    return Response.json({ error: "snapshot recorded" }, { status: 400 });
  }, 320);

  const style = document.createElement("style");
  style.textContent = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  document.head.appendChild(style);
  const css = (selector: string) => window.getComputedStyle(document.querySelector(selector)!);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].when_local, "2026-12-19T23:59:45-08:00");
  assert.equal(document.querySelector(".place-zone")?.textContent, pacific);
  assert.equal(document.querySelectorAll(".phone-dock button").length, 3);
  assert.equal(css(".phone-dock").position, "sticky");
  assert.equal(css(".locator").display, "none");
  assert.equal(css(".daily-nav .nav-btn").display, "none");
  await ui.click(".place-toggle");
  assert.equal(css(".locator").display, "flex");
  assert.equal(css(".locator input").fontSize, "16px");
  await ui.zone("Asia/Kolkata");
  assert.equal(document.querySelector(".place-zone")?.textContent, "Asia/Kolkata");
  assert.equal(calls.at(-1)?.when_local, "2026-12-20T13:29:45+05:30");
  await ui.click(".phone-nav .seg button:nth-child(3)");
  assert.equal(document.querySelector(".place-toggle")?.getAttribute("aria-expanded"), "false");
  assert.equal(document.querySelectorAll(".picker-grid button").length, 31);
  assert.equal(css(".picker-grid button").minHeight, "44px");
  assert.equal(document.querySelector('.picker-grid [aria-current="date"]')?.textContent, "20");
  const count = calls.length;
  await ui.click(".picker-grid button:last-of-type");
  assert.equal(document.querySelector('.picker-grid [aria-pressed="true"]')?.textContent, "31");
  assert.match(document.querySelector(".date-preview")!.textContent!, /Uttara Bhadrapada/);
  await ui.click(".list-toggle");
  assert.equal(document.querySelectorAll(".month-grid article").length, 31);
  await ui.click(".list-toggle");
  assert.equal(calls.length, count, "dates and list mode use the loaded month");
  await ui.click(".date-preview button");
  assert.equal(calls.at(-1)?.when_local, "2026-12-31T13:29:45");
  assert.equal(calls.at(-1)?.timezone, "Asia/Kolkata");
  await ui.click(".phone-nav > button");
  await ui.click(".phone-nav .seg button:nth-child(2)");
  assert.equal(document.querySelectorAll(".month-grid .day-open").length, 7);
  await ui.click(".day-open");
  assert.equal(calls.at(-1)?.when_local, "2026-12-14T13:29:45");
  assert.equal(window.history.state.panchang.view, "day");
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
      window.history.back();
    });
  });
  assert.equal(document.querySelector('.phone-nav [aria-pressed="true"]')?.textContent, "Week");
  assert.equal(document.querySelector(".day-cell.anchor")?.getAttribute("aria-label"), "2026-12-14");
  await ui.click(".day-open");
  const beforeRotation = calls.length;
  // happy-dom initializes matchMedia listeners on their first resize.
  await ui.resize(390);
  assert.equal(document.querySelector('.phone-nav [aria-pressed="true"]')?.textContent, "Day");
  await ui.resize(900);
  assert.equal(document.querySelector('[aria-selected="true"]')?.textContent, "Day");
  assert.equal(calls.length, beforeRotation);
});
