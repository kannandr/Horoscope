import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Window } from "happy-dom";

// WCAG relative luminance for the opaque sRGB colors used by the theme.
function luminance(hex: string) {
  assert.match(hex, /^#[a-f\d]{6}$/i);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test("text and primary actions retain 4.5:1 contrast in both themes", async (t) => {
  const dom = new Window();
  t.after(() => dom.happyDOM.close());
  const doc = dom.document;
  const style = doc.createElement("style");
  style.textContent = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  doc.head.appendChild(style);
  doc.body.innerHTML = `
    <form class="locator"><button class="pri">Search</button></form>
    <div class="subbar-nav"><button class="nav-btn today-btn active">Today</button></div>
    <div class="seg"><button aria-selected="true">Month</button></div>
    <div class="daily-nav"><button class="pri">Refresh</button></div>
    <button class="pri auspicious-submit">Find windows</button>
    <button class="pri horoscope-submit">Calculate</button>`;

  for (const theme of ["light", "dark"]) {
    doc.documentElement.dataset.theme = theme;
    const root = dom.getComputedStyle(doc.documentElement);
    const token = (name: string) => root.getPropertyValue(`--${name}`).trim();
    function check(fg: string, bg: string, label: string) {
      const [a, b] = [luminance(fg), luminance(bg)];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${theme} ${label}: ${ratio.toFixed(2)}:1`);
    }
    for (const bg of ["bg", "bg-card", "bg-elevated", "bg-hover", "bg-anchor", "bg-today"]) {
      for (const fg of ["ink", "ink-2", "ink-3", "ink-4", "accent", "start", "end"]) {
        check(token(fg), token(bg), `${fg} on ${bg}`);
      }
    }
    for (const name of ["tithi", "nakshatra", "accent"]) {
      check(token(name), token(`${name}-soft`), name);
    }
    check(token("bg-card"), token("accent-hover"), "hover");
    for (const button of doc.querySelectorAll("button")) {
      const { color, backgroundColor } = dom.getComputedStyle(button);
      check(color, backgroundColor, button.textContent);
    }
  }
});
