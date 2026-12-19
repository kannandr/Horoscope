import { translator, type Translator } from "./messages";

export const DEFAULT_MUHURTA_QUERY =
  "Find auspicious daytime windows this week for an important event. Prefer at least 45 minutes.";

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

// Parse all five languages regardless of the display language: a saved query
// can be resubmitted after a switch, or mix scripts and Western digits.
function normalizeQuery(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/[௦-௯౦-౯൦-൯०-९]/g, (digit) => {
    // Each of these decimal digit blocks starts at hex …6.
    return String((digit.charCodeAt(0) & 0xf) - 6);
  });
}

// Common small counts and durations, in addition to numeric input.
const numberWords = {
  0.5: "half an|half|அரை|అర|അര|आधा|आधे",
  1: "one|a|an|ஒரு|ஒன்று|ఒక|ఒక్క|ఒకటి|ഒരു|ഒന്ന്|एक",
  1.5: "one and a half|ஒன்றரை|ഒന്നര|डेढ़|डेढ",
  2: "two|இரண்டு|இரு|రెండు|രണ്ട്|രണ്ടു|दो",
  3: "three|மூன்று|మూడు|മൂന്ന്|മൂന്നു|तीन",
  4: "four|நான்கு|నాలుగు|നാല്|चार",
  5: "five|ஐந்து|ఐదు|അഞ്ച്|पाँच|पांच",
  6: "six|ஆறு|ఆరు|ആറ്|छह|छः",
  7: "seven|ஏழு|ఏడు|ഏഴ്|सात",
  8: "eight|எட்டு|ఎనిమిది|എട്ട്|आठ",
  9: "nine|ஒன்பது|తొమ్మిది|ഒമ്പത്|नौ",
  10: "ten|பத்து|పది|പത്ത്|दस",
  14: "fourteen|பதினான்கு|పద్నాలుగు|പതിനാല്|चौदह",
  15: "fifteen|பதினைந்து|పదిహేను|പതിനഞ്ച്|पंद्रह|पन्द्रह",
  20: "twenty|இருபது|ఇరవై|ഇരുപത്|बीस",
  30: "thirty|முப்பது|ముప్పై|മുപ്പത്|तीस",
  45: "forty-five|forty five|நாற்பத்தைந்து|நாற்பத்து ஐந்து|నలభై ఐదు|నలభైఐదు|നാൽപ്പത്തിയഞ്ച്|നാല്പത്തിയഞ്ച്|पैंतालीस",
  60: "sixty|அறுபது|అరవై|അറുപത്|साठ",
  90: "ninety|தொண்ணூறு|తొంభై|തൊണ്ണൂറ്|തൊണ്ണൂറു|नब्बे"
};
const numbers = new Map<string, number>();
for (const [value, words] of Object.entries(numberWords)) {
  for (const word of words.split("|")) numbers.set(word, Number(value));
}

// Match stems for inflected forms such as நாட்களில், రోజుల్లో, ദിവസത്തേക്ക്
// and दिनों. JS \b only works for the English alternatives.
const quantity = String.raw`(\d+(?:\.\d+)?|(?<![\p{L}\p{M}])(?:${[...numbers.keys()].join("|")})(?![a-z]))\s*`;
const days = new RegExp(quantity + String.raw`(?:days?\b|நாட்|நாள்|தின|రోజు|దిన|ദിവസ|ദിന|നാൾ|നാളു|दिन)`, "u");
const weeks = new RegExp(quantity + String.raw`(?:weeks?\b|வார|వార|ആഴ്ച|सप्ताह|हफ़?्त)`, "u");
const hours = new RegExp(quantity + String.raw`(?:hours?\b|hrs?\b|h(?=\b|\d)|மணி|గంట|മണിക്കൂ|घंट|घण्ट)`, "u");
const mixedHours = new RegExp(quantity + String.raw`and\s+(?:a\s+)?half\s+(?:hours?|hrs?)\b`, "u");
const minutes = new RegExp(quantity + String.raw`(?:min(?:ute)?s?\b|m\b|நிமி|నిమి|నిము[షశ]|മിനി[റട]|मिनि?ट)`, "u");

function amount(text: string, pattern: RegExp): number | undefined {
  const value = text.match(pattern)?.[1];
  return value === undefined ? undefined : numbers.get(value) ?? Number(value);
}

export type ParsedMuhurtaIntent = {
  date_start: string;
  date_end: string;
  min_duration_minutes: number;
  purpose_preset: string;
  interpretation: string;
};

/** The optional formatters change only the summary, never the API fields. */
export function parseMuhurtaQuery(
  text: string,
  anchorIso: string,
  t: Translator = translator("en"),
  formatDate: (iso: string) => string = (iso) => iso
): ParsedMuhurtaIntent {
  const normalized = normalizeQuery(text);
  const isoDate = /\b\d{4}-\d{2}-\d{2}\b/g;
  const dates = (normalized.match(isoDate) ?? []).sort();
  const query = normalized.replace(isoDate, " ");
  const tomorrow = /(?:\btomorrow\b|நாளை|రేపు|రేపటి|നാളെ|(?<![\p{L}\p{M}])कल(?![\p{L}\p{M}]))/u.test(query);
  const today = /(?:\btoday\b|இன்று|இன்றைய|ఈరోజు|ఈ రోజు|ഇന്ന്|ഇന്നത്തെ|आज)/u.test(query);
  const date_start = dates[0] ?? (tomorrow ? addDaysIso(anchorIso, 1) : anchorIso);
  const weekCount = amount(query, weeks);
  const defaultDays = today || tomorrow ? 1 : 7;
  const dayCount = amount(query, days) ?? (weekCount === undefined ? defaultDays : weekCount * 7);
  const date_end = dates[1] ?? addDaysIso(date_start, Math.min(62, Math.max(1, Math.ceil(dayCount))) - 1);

  const wholeHours = amount(query, mixedHours);
  const h = wholeHours !== undefined ? wholeHours + 0.5 :
    amount(query, hours) ?? (query.includes("గంటన్నర") ? 1.5 : undefined);
  const m = amount(query, minutes);
  const min_duration_minutes = h === undefined && m === undefined
    ? 30
    : Math.max(15, Math.ceil((h ?? 0) * 60 + (m ?? 0)));

  // The engine stops at 62 days even for a longer explicit ISO range.
  const lastDay = addDaysIso(date_start, 61);
  const effectiveEnd = date_end > lastDay ? lastDay : date_end;
  const spanDays = Math.round((Date.parse(effectiveEnd) - Date.parse(date_start)) / 86_400_000) + 1;
  const interpretation = t("{start} → {end} · Days: {days} · Minimum duration: {minutes} minutes", {
    start: formatDate(date_start),
    end: formatDate(effectiveEnd),
    days: spanDays,
    minutes: min_duration_minutes
  });

  return {
    date_start,
    date_end: effectiveEnd,
    min_duration_minutes,
    purpose_preset: "south_indian_tamil_general",
    interpretation
  };
}
