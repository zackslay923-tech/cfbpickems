// 12-team College Football Playoff bracket: structure, ESPN parsing, scoring.
// Pure functions only, so they can be run outside the app.

export const ROUND_POINTS = { r1: 1, qf: 2, sf: 4, final: 8 };
export const CFP_ENTRY_FEE = 5;

// Order matters: every slot comes after the slots that feed it.
export const SLOTS = {
  r1_a: { round: "r1", from: [{ seed: 8 }, { seed: 9 }] },
  r1_b: { round: "r1", from: [{ seed: 5 }, { seed: 12 }] },
  r1_c: { round: "r1", from: [{ seed: 6 }, { seed: 11 }] },
  r1_d: { round: "r1", from: [{ seed: 7 }, { seed: 10 }] },
  qf_a: { round: "qf", from: [{ seed: 1 }, { win: "r1_a" }] },
  qf_b: { round: "qf", from: [{ seed: 4 }, { win: "r1_b" }] },
  qf_c: { round: "qf", from: [{ seed: 3 }, { win: "r1_c" }] },
  qf_d: { round: "qf", from: [{ seed: 2 }, { win: "r1_d" }] },
  sf_a: { round: "sf", from: [{ win: "qf_a" }, { win: "qf_b" }] },
  sf_b: { round: "sf", from: [{ win: "qf_d" }, { win: "qf_c" }] },
  final: { round: "final", from: [{ win: "sf_a" }, { win: "sf_b" }] },
};
export const SLOT_IDS = Object.keys(SLOTS);
export const ROUNDS = [
  { key: "r1", title: "First Round" },
  { key: "qf", title: "Quarterfinals" },
  { key: "sf", title: "Semifinals" },
  { key: "final", title: "National Championship" },
];
export const MAX_POINTS = SLOT_IDS.reduce((n, s) => n + ROUND_POINTS[SLOTS[s].round], 0);

// Seeds that can end up in semifinal A.
const SIDE_A = [1, 8, 9, 4, 5, 12];

export function teamsFor(slot, seeds, winners) {
  return SLOTS[slot].from.map((f) => (f.seed ? seeds?.[f.seed] : winners?.[f.win]) || null);
}

// Drops any pick that's no longer possible after an earlier pick changed.
export function sanitizePicks(picks, seeds) {
  const out = {};
  for (const slot of SLOT_IDS) {
    const p = picks?.[slot];
    if (p && teamsFor(slot, seeds, out).includes(p)) out[slot] = p;
  }
  return out;
}

const headlineOf = (ev) => ev?.competitions?.[0]?.notes?.[0]?.headline || "";
export const cfpEvents = (events) => (events || []).filter((ev) => /College Football Playoff/i.test(headlineOf(ev)));
const sideName = (c) => {
  const n = c?.team?.location || "";
  return !n || /^tbd$/i.test(n) ? null : n;
};

export function seedsFromEvents(events) {
  const seeds = {};
  for (const ev of cfpEvents(events)) {
    if (!/First Round|Quarterfinal/i.test(headlineOf(ev))) continue;
    for (const c of ev.competitions[0].competitors || []) {
      const name = sideName(c), seed = Number(c.curatedRank?.current);
      if (name && seed >= 1 && seed <= 12 && !seeds[seed]) seeds[seed] = name;
    }
  }
  // A wrong seed would silently build a wrong bracket, so require all twelve
  // and the four first-round matchups to line up with what ESPN scheduled.
  const names = Object.values(seeds);
  if (names.length !== 12 || new Set(names).size !== 12) return { ok: false, seeds };
  const matchups = cfpEvents(events)
    .filter((ev) => /First Round/i.test(headlineOf(ev)))
    .map((ev) => ev.competitions[0].competitors.map(sideName).sort().join("|"));
  const ok = ["r1_a", "r1_b", "r1_c", "r1_d"].every((s) => matchups.includes(teamsFor(s, seeds).slice().sort().join("|")));
  return { ok, seeds };
}

export function firstKickoffMs(events) {
  const times = cfpEvents(events).map((ev) => Date.parse(ev.date)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

export function resultsFromEvents(events, seeds) {
  const seedOf = new Map(Object.entries(seeds || {}).map(([s, n]) => [n, Number(s)]));
  const winners = {}, games = {};
  let titleTotal = null;
  for (const ev of cfpEvents(events)) {
    const head = headlineOf(ev);
    const comps = ev.competitions[0].competitors || [];
    const names = comps.map(sideName).filter(Boolean);
    let slot = null;
    if (/First Round/i.test(head)) {
      slot = ["r1_a", "r1_b", "r1_c", "r1_d"].find((s) => names.length && names.every((n) => teamsFor(s, seeds).includes(n)));
    } else if (/Quarterfinal/i.test(head)) {
      slot = ["qf_a", "qf_b", "qf_c", "qf_d"].find((s) => names.includes(teamsFor(s, seeds)[0]));
    } else if (/Semifinal/i.test(head)) {
      // Until teams are set, go by the 2026 hosting bowls: the Orange Bowl takes
      // the 1/4 side and the Sugar Bowl the 2/3 side.
      if (names.length) slot = SIDE_A.includes(seedOf.get(names[0])) ? "sf_a" : "sf_b";
      else if (/Orange Bowl/i.test(head)) slot = "sf_a";
      else if (/Sugar Bowl/i.test(head)) slot = "sf_b";
    } else if (/Championship/i.test(head)) {
      slot = "final";
    }
    if (!slot) continue;

    const status = ev.status?.type || {};
    const scores = comps.map((c) => ({ name: sideName(c), pts: Number(c.score), won: c.winner === true }));
    games[slot] = {
      kickoffMs: Date.parse(ev.date),
      bowl: head,
      city: [ev.competitions[0].venue?.address?.city, ev.competitions[0].venue?.address?.state].filter(Boolean).join(", "),
      state: status.completed ? "final" : status.state === "in" ? "live" : "pre",
      detail: status.shortDetail || "",
      scores,
    };
    if (status.completed) {
      const win = scores.find((s) => s.won) || [...scores].sort((a, b) => b.pts - a.pts)[0];
      if (win?.name) winners[slot] = win.name;
      if (slot === "final" && scores.every((s) => Number.isFinite(s.pts))) titleTotal = scores.reduce((n, s) => n + s.pts, 0);
    }
  }
  return { winners, games, titleTotal };
}

export function scoreBracket(picks, seeds, winners) {
  const out = new Set();
  for (const slot of SLOT_IDS) {
    if (!winners[slot]) continue;
    for (const t of teamsFor(slot, seeds, winners)) if (t && t !== winners[slot]) out.add(t);
  }
  let points = 0, possible = 0;
  for (const slot of SLOT_IDS) {
    const pick = picks?.[slot], value = ROUND_POINTS[SLOTS[slot].round];
    if (!pick) continue;
    if (winners[slot]) { if (winners[slot] === pick) points += value; }
    else if (!out.has(pick)) possible += value;
  }
  return { points, max: points + possible, eliminatedTeams: out };
}

// Highest points first. Once the title game is final, ties for first go to the
// closest guess at its total points; an equal guess splits the pot.
export function rankBrackets(entries, seeds, winners, titleTotal) {
  const diff = (e) => (titleTotal == null || e.tiebreaker == null ? Infinity : Math.abs(e.tiebreaker - titleTotal));
  const rows = entries
    .map((e) => ({ ...e, ...scoreBracket(e.picks, seeds, winners) }))
    .sort((a, b) => b.points - a.points || (winners.final ? diff(a) - diff(b) : b.max - a.max) || String(a.lastName).localeCompare(String(b.lastName)));
  if (winners.final && rows.length) {
    const top = rows.filter((r) => r.points === rows[0].points);
    const best = Math.min(...top.map(diff));
    for (const r of top) if (diff(r) === best) r.isWinner = true;
  }
  return rows;
}
