/* =====================================================================
   What the alert email says, and when to send one. Pure functions (no network),
   used by check.mjs.

   Every issue body carries one hidden-ish line per spot/day, which is the only
   memory the job has between runs:
     alert-key: burnout-2026-12-26 · hours 6-8     (we said it looks Good+)
     down-key: burnout-2026-12-26                  (we said it got worse)
   The newest line for a spot/day is its current state:
     nothing yet / last was "down"  + Good now       → alert (again)
     last was "alert"               + clearly worse  → downgrade note
   ===================================================================== */
export const RULES = {
  dropBelow: 6.5,         // Good starts at 7; only send a downgrade when the day's best is under this (no flip-flop emails)
  maxPerDay: 3,           // at most this many messages about one spot/day
};
const H12 = s => { const m = s.match(/(\d+)([ap])/); return +m[1] % 12 + (m[2] === "p" ? 12 : 0); };

/* issues (any order) → Map key → { last: "alert"|"down", count, h1, h2 } */
export function readState(issues) {
  const state = new Map();
  for (const i of [...issues].sort((a, b) => a.number - b.number)) {
    for (const block of (i.body || "").split(/\n---\n/)) {
      for (const m of block.matchAll(/(alert|down)-key: ([\w-]+\d{4}-\d\d-\d\d)(?: · hours (\d+)-(\d+))?/g)) {
        const s = state.get(m[2]) || { count: 0 };
        s.last = m[1]; s.count++;
        if (m[1] === "alert") {
          const t = block.match(/(\d+[ap])–(\d+[ap])/);          // issues before 2026-12-24 have no "hours"
          if (m[3]) { s.h1 = +m[3]; s.h2 = +m[4]; } else if (t) { s.h1 = H12(t[1]); s.h2 = H12(t[2]); }
        }
        state.set(m[2], s);
      }
    }
  }
  return state;
}

/* windows: [{ key, ... }] Good+ now.  days: Map key → { best } (best 2 h daylight score now) for spots with full data.
   nowKey: "YYYY-MM-DDTHH" in LA. */
export function plan(windows, days, state, nowKey) {
  const fresh = windows.filter(w => { const s = state.get(w.key); return !s || (s.last === "down" && s.count < RULES.maxPerDay); })
    .map(w => ({ ...w, again: state.has(w.key) }));
  const down = [];
  for (const [key, s] of state) {
    if (s.last !== "alert" || s.h1 == null || s.count >= RULES.maxPerDay) continue;
    const day = key.slice(-10), start = `${day}T${String(s.h1).padStart(2, "0")}`;
    if (start <= nowKey) continue;                                // already started: too late to be useful
    const d = days.get(key);
    if (d && d.best < RULES.dropBelow) down.push({ key, day, h1: s.h1, h2: s.h2, ...d });
  }
  return { fresh, down };
}

const hr = h => `${h % 12 || 12}${h < 12 || h === 24 ? "a" : "p"}`;
const shortDay = day => new Date(day + "T12:00Z").toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric", timeZone: "UTC" }).replace(",", "");
const one = x => `${x.name} ${shortDay(x.day)} ${hr(x.h1)}–${hr(x.h2)}`;

/* fresh items: { key, name, day, h1, h2, tier, score, size, held, detail }; down items: { key, name, day, h1, h2, best, tier, size, held } */
export function render({ fresh, down, skipped = [], owner, asOf, appURL }) {
  if (!fresh.length && !down.length) return null;
  const best = [...fresh].sort((a, b) => b.score - a.score), byTime = (a, b) => a.day.localeCompare(b.day) || a.h1 - b.h1 || (b.score ?? 0) - (a.score ?? 0);
  // The subject has to stand on its own: phones often show nothing else.
  const list = (xs, n, f) => xs.slice(0, n).map(f).join(" · ") + (xs.length > n ? ` · +${xs.length - n} more` : "");
  const parts = [];
  if (fresh.length) parts.push("🌊 " + list(best, down.length ? 2 : 3, x => `${one(x)} ${x.tier} ${x.score.toFixed(1)}, ${x.size} ft`));
  if (down.length) parts.push("⬇️ Worse now: " + list([...down].sort(byTime), fresh.length ? 1 : 3, x => `${one(x)} ${x.tier} ${x.best.toFixed(1)}`));
  const link = x => `[${x.name}](${appURL}#/spot/${x.key.slice(0, -11)})`;
  const out = [`@${owner} Forecast as of **${asOf}**. The app keeps updating after this, so check that day in the app before you go.`];
  if (down.length) out.push("", "### ⬇️ Worse than I told you", "", "| Spot | When | Now | Size | Why |", "|---|---|---|---|---|",
    ...[...down].sort(byTime).map(x => `| ${link(x)} | ${shortDay(x.day)} ${hr(x.h1)}–${hr(x.h2)} | ${x.tier} ${x.best.toFixed(1)} | ${x.size} ft | ${x.held} |`));
  if (fresh.length) out.push("", "### 🌊 Looking good", "", "| Spot | When | Rating | Size | Held back by |", "|---|---|---|---|---|",
    ...[...fresh].sort(byTime).map(x => `| ${link(x)} | ${shortDay(x.day)} ${hr(x.h1)}–${hr(x.h2)} | **${x.tier} ${x.score.toFixed(1)}**${x.again ? " (back on)" : ""} | ${x.size} ft | ${x.held} |`),
    "", "#### Details", "", ...[...fresh].sort(byTime).map(x => `**${one(x)}**\n${x.detail}\n`));
  if (skipped.length) out.push("", `Not checked this time (wave or tide data was missing): ${skipped.join(", ")}.`);
  out.push("", ...down.map(x => `<sub>down-key: ${x.key}</sub>`), ...fresh.map(x => `<sub>alert-key: ${x.key} · hours ${x.h1}-${x.h2}</sub>`),
    "<sub>Automatic, from the surf-alerts workflow.</sub>");
  return { title: parts.join(" | ").slice(0, 240), body: out.join("\n") };
}
