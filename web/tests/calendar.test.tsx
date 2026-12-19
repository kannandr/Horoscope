import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import Home from "../app/page";

const pacific = "America/Los_Angeles";
const chennai = { label: "Chennai", latitude: 13.08, longitude: 80.27, timezone: "Asia/Kolkata" };

async function mount(t: TestContext, fetcher: typeof fetch) {
  const dom = new Window({ url: "http://localhost/" });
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
