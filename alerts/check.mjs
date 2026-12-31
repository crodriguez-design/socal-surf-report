/* =====================================================================
   Surf alerts — runs on GitHub's schedule (see .github/workflows/surf-alerts.yml).
   Loads the SAME rating engine as the app (model.js) and looks at the next
   ALERT.hours hours of daylight for every spot. Opens ONE issue per run, with:
     - every new Good+ window (day, time, size, score — in the title too), and
     - a "worse now" note when a window it already told you about drops off.
   What to send and how it reads is in digest.mjs. A spot whose main wave
   forecast (CDIP, ECMWF-driven) is missing is skipped and retried next run:
   8 of the first 69 alerts used the fallback and were ~1.5 ft off (2026-12-24).
   The issue @mentions the owner instead of assigning: the "assigned" email has
   no report in it, the mention email has the whole thing.

   Also runs the weekly accuracy check (alerts/accuracy.mjs) on the Monday
   morning run, and opens an issue only if the forecast has drifted.

   Run locally (reads past alerts, prints instead of opening issues):  node alerts/check.mjs
   Force the accuracy check:                         FORCE_ACCURACY=1 node alerts/check.mjs
   ===================================================================== */
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { runAccuracyCheck } from "./accuracy.mjs";
import { readState, plan, render } from "./digest.mjs";

const ALERT = {
  minTier: "Good",        // "Good" or "Perfect"
  hours: 48,              // how far ahead to look
  minWindow: 2,           // at least this many Good+ hours in a row
  appURL: "https://crodriguez-design.github.io/socal-surf-report/",
  label: "surf-alert",
};

/* ---- load model.js into a sandbox (it was written for the browser) ---- */
const code = await readFile(new URL("../model.js", import.meta.url), "utf8");
const ctx = vm.createContext({ fetch, AbortSignal, URL, Intl, console, setTimeout, clearTimeout, document: { querySelector: () => null } });
vm.runInContext(code + "\n;globalThis.__m = { SPOTS, TIERS, loadSpot, loadMop, laNowKey, build, tierOf, fmtRange, hourLabel, dayLabel, summary, limText, addH };", ctx);
const M = ctx.__m;
const minScore = M.TIERS.find(t => t.name === ALERT.minTier).min;

/* ---- find Good+ windows ---- */
const found = [], days = new Map(), skipped = [];
const wait = ms => new Promise(r => setTimeout(r, ms));
for (const spot of M.SPOTS) {
  let d;
  try {
    const raw = await M.loadSpot(spot);
    // the ECMWF-driven nearshore run is what the size ratings are tuned to: retry it, never alert without it
    for (let n = 0; spot.mop && raw.mop?.kind !== "ecmwf_fc" && n < 2; n++) {
      await wait(4000);
      const again = await M.loadMop(spot.mop, "ecmwf_fc");
      if (again) { raw.mopAlt = raw.mop; raw.mop = again; }
    }
    if (spot.mop && raw.mop?.kind !== "ecmwf_fc") { skipped.push(spot.short || spot.name); console.log(`${spot.name}: skipped (main wave data missing)`); continue; }
    if (raw.tideH.error) { skipped.push(spot.short || spot.name); console.log(`${spot.name}: skipped (tide missing: ${raw.tideH.error})`); continue; }
    d = M.build(spot, raw);
  }
  catch (e) { skipped.push(spot.short || spot.name); console.log(`${spot.name}: couldn't load (${e.message})`); continue; }
  const hrs = d.hours.slice(0, ALERT.hours);
  let run = [];
  const flush = () => {
    if (run.length >= ALERT.minWindow) {
      const day = run[0].k.slice(0, 10);
      const peak = run.reduce((a, b) => (b.a.score > a.a.score ? b : a));
      const prev = found.find(f => f.spot.id === spot.id && f.day === day);
      if (!prev || peak.a.score > prev.peak.a.score) {
        if (prev) found.splice(found.indexOf(prev), 1);
        found.push({ spot, day, run: [...run], peak, fconf: d.fconf?.[day] });
      }
    }
    run = [];
  };
  for (const h of hrs) { if (h.daylight && h.a.score >= minScore) run.push(h); else flush(); }
  flush();
  // best 2 hours of each day right now, to spot days that got worse since we alerted
  for (const [day, b] of Object.entries(d.best)) {
    const a = b.h.a;
    days.set(`${spot.id}-${day}`, { name: spot.short || spot.name, best: b.s, tier: M.tierOf(b.s).name, size: M.fmtRange(a.surfLo, a.surfHi), held: M.limText(a) });
  }
  console.log(`${spot.name}: ${found.filter(f => f.spot.id === spot.id).length} window(s)`);
}

/* ---- report ---- */
const items = found.map(f => {
  const a = f.peak.a, t = M.tierOf(a.score), h1 = +f.run[0].k.slice(11, 13);
  return {
    key: `${f.spot.id}-${f.day}`, name: f.spot.short || f.spot.name, day: f.day, h1, h2: +f.run.at(-1).k.slice(11, 13) + 1,
    tier: t.name, score: a.score, size: M.fmtRange(a.surfLo, a.surfHi),
    held: a.limiters.length ? M.limText(a) : "nothing",
    detail: [
      `- ${M.summary(f.peak)}`,
      `- Wind: ${Math.round(f.peak.wind.spd)} kt from ${Math.round(f.peak.wind.dir)}° — ${a.windTag.toLowerCase()} (${f.peak.wind.model})`,
      f.peak.crowd ? `- 👥 ${f.peak.crowd.text}` : null,
      a.runoff ? `- 💧 Runoff warning: ${a.runoff.rain72.toFixed(2)}" of rain in the last 72 h (health risk; not part of the rating)` : null,
      f.fconf ? `- Forecast confidence: **${{ high: "solid", medium: "fair", low: "shaky" }[f.fconf.level]}** (the two nearshore forecasts differ by about ±${f.fconf.spread}%)` : null,
    ].filter(Boolean).join("\n"),
  };
});

/* ---- weekly accuracy check: Monday's morning run (13 UTC), or FORCE_ACCURACY=1 ---- */
const nowUTC = new Date();
let acc = null;
if (process.env.FORCE_ACCURACY || (nowUTC.getUTCDay() === 1 && nowUTC.getUTCHours() < 18)) {
  acc = await runAccuracyCheck();
  console.log("\nAccuracy check:\n" + acc.lines.map(l => "  " + l).join("\n") + (acc.ok ? "\n  → all within limits" : "\n  → DRIFT: " + acc.problems.join("; ")));
}

const token = process.env.GITHUB_TOKEN, live = !!(token && process.env.GITHUB_REPOSITORY);
const repo = process.env.GITHUB_REPOSITORY || "crodriguez-design/socal-surf-report", owner = repo.split("/")[0];
const gh = (path, opts = {}) => fetch(`https://api.github.com/repos/${repo}${path}`, {
  ...opts, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Accept: "application/vnd.github+json", "Content-Type": "application/json" },
}).then(r => { if (!r.ok) throw new Error(`${r.status} ${path}`); return r.json(); });

const existing = await gh(`/issues?labels=${ALERT.label}&state=all&per_page=100`);
const asOf = new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const msg = render({ ...plan(items, days, readState(existing), M.laNowKey()), skipped, owner, asOf, appURL: ALERT.appURL });
if (!msg) console.log("nothing new to alert");
else if (!live) console.log(`\nWould send:\n${msg.title}\n\n${msg.body}`);
else {
  await gh(`/issues`, { method: "POST", body: JSON.stringify({ ...msg, labels: [ALERT.label] }) });
  console.log("alerted:", msg.title);
}

// accuracy drift → one issue per week (only when something is off)
if (live && acc && !acc.ok) {
  const wk = nowUTC.toISOString().slice(0, 10);
  const prior = await gh(`/issues?labels=accuracy-check&state=all&per_page=20`);
  if (!prior.some(i => (i.body || "").includes(`accuracy-key: ${wk}`))) {
    await gh(`/issues`, { method: "POST", body: JSON.stringify({
      title: `⚠️ Forecast accuracy ${wk}: ${acc.problems.join("; ")}`.slice(0, 240),
      body: [`@${owner} The weekly accuracy check found something off. Ask Claude to look at it.`, "", "**Problems:**", ...acc.problems.map(p => "- " + p), "", "**Full check:**", ...acc.lines.map(l => "- " + l), "", `<sub>accuracy-key: ${wk} · automatic, from alerts/accuracy.mjs</sub>`].join("\n"),
      labels: ["accuracy-check"] }) });
    console.log("opened accuracy-drift issue");
  }
}
