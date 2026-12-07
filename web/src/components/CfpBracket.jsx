import React, { useEffect, useMemo, useRef, useState } from "react";
import { collection, doc, onSnapshot, query, where, getDoc, setDoc, runTransaction, serverTimestamp, Timestamp } from "firebase/firestore";
import { db } from "../firebase";
import TeamLogo from "./TeamLogo";
import {
  SLOTS, SLOT_IDS, ROUND_POINTS, MAX_POINTS, CFP_ENTRY_FEE,
  teamsFor, sanitizePicks, seedsFromEvents, firstKickoffMs, resultsFromEvents, rankBrackets,
} from "../lib/cfp";

const espnUrl = (year) =>
  `https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?year=${year}&week=1&seasontype=3&groups=80&limit=300`;

const card = { background: "#121a2b", border: "1px solid #1f2a44", borderRadius: 16, padding: 14, marginBottom: 14 };
const input = { width: "100%", boxSizing: "border-box", background: "#0e1524", color: "#eef2ff", border: "1px solid #2a3655", borderRadius: 10, padding: "10px 12px", fontSize: 16 };
const primary = { background: "#6aa2ff", color: "#07152b", border: 0, borderRadius: 10, padding: "11px 16px", fontWeight: 700, cursor: "pointer" };
const neutral = { background: "transparent", color: "#cfd8f0", border: "1px solid #2a3655", borderRadius: 10, padding: "8px 12px", fontWeight: 600, cursor: "pointer" };
const muted = { color: "#9aa4c7", fontSize: 12.5, lineHeight: 1.5 };

const etLabel = (ms) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms);

// Top-to-bottom order of games in each column, matching ESPN's bracket: each
// consecutive pair feeds one game in the next column. A number is a bye seed.
const COLUMNS = [
  { round: "r1", tab: "First Round", cells: ["r1_b", 4, "r1_a", 1, "r1_c", 3, "r1_d", 2] },
  { round: "qf", tab: "Quarterfinals", cells: ["qf_b", "qf_a", "qf_c", "qf_d"] },
  { round: "sf", tab: "Semifinals", cells: ["sf_a", "sf_b"] },
  { round: "final", tab: "Championship", cells: ["final"] },
];
const CELL_H = 128; // height of one cell in the left-most column shown
const GAP = 20;
const line = "1px solid #3a4668";

const shortWhen = (ms) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms).replace(", ", " · ");

function TeamRow({ team, seed, label, selected, disabled, mark, score, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      style={{
        display: "flex", alignItems: "center", gap: 7, width: "100%", height: 34, minHeight: 0, textAlign: "left",
        padding: "0 8px", border: 0, borderLeft: selected ? "4px solid #3b82f6" : "4px solid transparent", borderRadius: 0,
        background: selected ? "rgba(59,130,246,0.22)" : "transparent", color: "#eef2ff", opacity: 1,
        cursor: disabled ? "default" : "pointer",
      }}
    >
      <span style={{ width: 22, height: 22, flexShrink: 0 }}>{team ? <TeamLogo school={team} size={22} /> : <span style={{ display: "block", width: 18, height: 18, margin: 2, borderRadius: 4, background: "#222c48" }} />}</span>
      <span style={{ width: 15, fontSize: 11, color: "#9aa4c7", textAlign: "right", flexShrink: 0 }}>{seed || ""}</span>
      <span style={{ flex: 1, minWidth: 0, fontWeight: selected ? 800 : 600, fontSize: 12.5, lineHeight: 1.1, color: team ? "#eef2ff" : "#7d8ab8", fontStyle: team ? "normal" : "italic", overflow: "hidden" }}>{team ? label(team) : disabled ? "" : "Make a pick"}</span>
      {score != null && <span style={{ fontWeight: 800, fontSize: 13 }}>{score}</span>}
      {mark && <span aria-label={mark === "✓" ? "correct" : "wrong"} style={{ fontWeight: 800, color: mark === "✓" ? "#22c55e" : "#f0596b" }}>{mark}</span>}
      {!mark && selected && !disabled && <span aria-hidden="true" style={{ fontWeight: 800, color: "#8ab4ff" }}>✓</span>}
    </button>
  );
}

// `picks` drives which teams appear in later rounds; with onPick it's the
// entry form, without it a read-only view marked against real results.
function BracketView({ seeds, picks, results, label, bowlName, onPick, isMobile }) {
  const [start, setStart] = useState(0);
  const scroller = useRef(null);
  const seedOf = useMemo(() => new Map(Object.entries(seeds).map(([s, n]) => [n, s])), [seeds]);
  const width = isMobile ? 246 : 220;

  const show = (i) => {
    setStart(i);
    if (scroller.current) scroller.current.scrollLeft = 0;
  };
  const gamesIn = (col) => col.cells.filter((c) => typeof c === "string");
  const pickedIn = (col) => gamesIn(col).filter((s) => picks[s]).length;

  const renderGame = (slot) => {
    const game = results.games[slot];
    const winner = results.winners[slot];
    // ESPN lists the lower-seeded side on top.
    const teams = slot === "final" ? teamsFor(slot, seeds, picks) : teamsFor(slot, seeds, picks).slice().reverse();
    const round = SLOTS[slot].round;
    const title = !game ? "" : round === "r1" ? game.city : [bowlName(game.bowl).replace(/^CFP (Quarterfinal|Semifinal) · /, ""), game.city].filter(Boolean).join(" · ");
    const when = !game ? "" : game.state === "pre" ? shortWhen(game.kickoffMs) : game.detail;
    return (
      <div data-slot={slot} style={{ width: "100%" }}>
        <div style={{ height: 26, display: "flex", alignItems: "flex-end", paddingBottom: 2, overflow: "hidden" }}>
          <span style={{ fontSize: 10.5, fontWeight: 700, color: "#f0b429", lineHeight: "12px" }}>{title}</span>
        </div>
        <div style={{ background: "#0e1524", border: "1px solid #2a3655", borderRadius: 8, overflow: "hidden" }}>
          {teams.map((team, i) => {
            const selected = !!team && picks[slot] === team;
            const score = game && game.state !== "pre" ? game.scores.find((s) => s.name === team)?.pts : null;
            return (
              <TeamRow
                key={team || i}
                team={team}
                seed={seedOf.get(team)}
                label={label}
                selected={selected}
                disabled={!onPick}
                mark={!onPick && selected && winner ? (winner === team ? "✓" : "✗") : null}
                score={Number.isFinite(score) ? score : null}
                onClick={() => (team ? onPick?.(slot, team) : show(COLUMNS.findIndex((col) => col.round === round) - 1))}
              />
            );
          })}
          <div style={{ height: 17, padding: "0 8px", fontSize: 10, lineHeight: "17px", borderTop: "1px solid #1f2a44", color: game?.state === "live" ? "#f0596b" : "#7d8ab8", whiteSpace: "nowrap", overflow: "hidden" }}>
            {!onPick && winner && !teams.includes(winner) ? `Won by ${label(winner)}` : when}
          </div>
        </div>
      </div>
    );
  };

  const renderBye = (seed) => (
    <div style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, height: 52, boxSizing: "border-box", padding: "0 10px", background: "#0e1524", border: "1px solid #2a3655", borderRadius: 8 }}>
      <span style={{ width: 30, height: 30, flexShrink: 0 }}><TeamLogo school={seeds[seed]} size={30} /></span>
      <span style={{ fontSize: 11, color: "#9aa4c7" }}>{seed}</span>
      <span style={{ flex: 1, minWidth: 0, fontWeight: 700, fontSize: 12.5, lineHeight: 1.15 }}>{label(seeds[seed])}</span>
      <span style={{ fontSize: 10, fontWeight: 700, color: "#7d8ab8" }}>BYE</span>
    </div>
  );

  const next = COLUMNS[start + 1];
  const roundDone = pickedIn(COLUMNS[start]) === gamesIn(COLUMNS[start]).length;

  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 6 }}>
        {COLUMNS.map((col, i) => (
          <button
            key={col.round}
            type="button"
            onClick={() => show(i)}
            aria-current={start === i ? "step" : undefined}
            style={{
              flexShrink: 0, height: "auto", width: "auto", padding: "6px 12px", borderRadius: 999, fontSize: 12, fontWeight: 700, cursor: "pointer",
              background: start === i ? "#eef2ff" : "transparent", color: start === i ? "#07152b" : "#cfd8f0", border: "1px solid #2a3655",
            }}
          >
            {col.tab}{onPick && pickedIn(col) === gamesIn(col).length ? " ✓" : ""}
          </button>
        ))}
      </div>
      <div style={{ ...muted, marginBottom: 4 }}>
        {ROUND_POINTS[COLUMNS[start].round]} point{ROUND_POINTS[COLUMNS[start].round] === 1 ? "" : "s"} per correct pick in this round.{onPick ? " Tap a team to move it on." : ""}
      </div>

      <div ref={scroller} style={{ overflowX: "auto", paddingBottom: 6, WebkitOverflowScrolling: "touch" }}>
        <div style={{ display: "flex", gap: GAP, width: "max-content" }}>
          {COLUMNS.slice(start).map((col, c) => (
            <div key={col.round} style={{ width, flexShrink: 0 }}>
              {col.cells.map((cell, i) => (
                <div key={cell} style={{ position: "relative", height: CELL_H * 2 ** c, display: "flex", alignItems: "center" }}>
                  {typeof cell === "string" ? renderGame(cell) : renderBye(cell)}
                  {col.round !== "final" && (
                    <>
                      <span aria-hidden="true" style={{ position: "absolute", left: "100%", width: GAP / 2, top: "50%", borderTop: line }} />
                      <span aria-hidden="true" style={{ position: "absolute", left: `calc(100% + ${GAP / 2}px)`, top: i % 2 ? 0 : "50%", height: "50%", borderLeft: line }} />
                    </>
                  )}
                  {c > 0 && <span aria-hidden="true" style={{ position: "absolute", right: "100%", width: GAP / 2, top: "50%", borderTop: line }} />}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>

      {onPick && next && roundDone && (
        <button type="button" onClick={() => show(start + 1)} style={{ ...primary, width: "100%", marginTop: 8 }}>
          Next: {next.tab} →
        </button>
      )}
    </div>
  );
}

export default function CfpBracketPage({ header, isAdmin, isMobile, label, bowlName }) {
  const [year, setYear] = useState(null);
  const [cfg, setCfg] = useState(undefined);
  const [events, setEvents] = useState(null);
  const [espnError, setEspnError] = useState("");
  const [entries, setEntries] = useState([]);
  const [entriesError, setEntriesError] = useState("");
  const [now, setNow] = useState(() => Date.now());

  const [form, setForm] = useState({ firstName: "", lastName: "", venmo: "", venmoConfirmed: false });
  const [picks, setPicks] = useState({});
  const [tiebreaker, setTiebreaker] = useState("");
  const [code, setCode] = useState(null);
  const [loadCode, setLoadCode] = useState("");
  const [loadLastName, setLoadLastName] = useState("");
  const [showLoad, setShowLoad] = useState(false);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(null);

  useEffect(() => onSnapshot(doc(db, "config", "live"), (s) => setYear(Number(s.data()?.year) || null)), []);
  useEffect(() => onSnapshot(doc(db, "config", "cfpBracket"), (s) => setCfg(s.exists() ? s.data() : null)), []);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);

  const season = Number(cfg?.year) || year;
  const lockMs = cfg?.lockAt?.toMillis ? cfg.lockAt.toMillis() : null;
  const locked = !!lockMs && now >= lockMs;
  const accepting = !!cfg && cfg.open === true && !locked;

  // Scores come straight from ESPN; refreshed each minute once games start.
  useEffect(() => {
    if (!season) return;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(espnUrl(season));
        if (!res.ok) throw new Error(`ESPN ${res.status}`);
        const json = await res.json();
        if (!cancelled) { setEvents(json.events || []); setEspnError(""); }
      } catch (e) {
        if (!cancelled) setEspnError("Couldn't load playoff games from ESPN. Retrying…");
      }
    };
    load();
    const t = setInterval(load, locked ? 60000 : 600000);
    return () => { cancelled = true; clearInterval(t); };
  }, [season, locked]);

  useEffect(() => {
    if (!cfg || !season) return;
    return onSnapshot(
      query(collection(db, "brackets"), where("year", "==", season)),
      (snap) => { setEntries(snap.docs.map((d) => ({ docId: d.id, ...d.data() }))); setEntriesError(""); },
      (e) => setEntriesError("Couldn't load brackets: " + e.message)
    );
  }, [!!cfg, season]);

  const proposed = useMemo(() => (events ? seedsFromEvents(events) : null), [events]);
  const seeds = cfg?.seeds || (proposed?.ok ? proposed.seeds : null);
  const results = useMemo(() => resultsFromEvents(events || [], seeds || {}), [events, seeds]);
  const ranked = useMemo(() => rankBrackets(entries, seeds || {}, results.winners, results.titleTotal), [entries, seeds, results]);

  const complete = SLOT_IDS.every((s) => picks[s]);
  const ready = complete && form.firstName.trim() && form.lastName.trim() && form.venmo.trim() && form.venmoConfirmed && tiebreaker !== "";

  const pick = (slot, team) => setPicks((p) => sanitizePicks({ ...p, [slot]: team }, seeds));

  async function save() {
    if (!ready || saving) return;
    setSaving(true);
    setMsg("Saving…");
    const c = code || String(Math.floor(100000 + Math.random() * 900000));
    const id = `${season}_${c}`;
    const venmoKey = form.venmo.trim().toLowerCase().replace(/^@+/, "");
    let pushToken = null;
    try { pushToken = localStorage.getItem("pushToken"); } catch {}
    try {
      await runTransaction(db, async (tx) => {
        const lockRef = doc(db, "keys", `${season}_CFP_venmo_${venmoKey}`);
        const existing = await tx.get(lockRef);
        if (existing.exists() && existing.data().picksId !== id) throw new Error("DUPLICATE");
        tx.set(lockRef, { year: season, type: "venmo", value: venmoKey, picksId: id, createdAt: serverTimestamp() }, { merge: true });
        tx.set(doc(db, "brackets", id), {
          id, year: season, code: c,
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          lastNameLower: form.lastName.trim().toLowerCase(),
          venmo: form.venmo.trim(),
          venmoConfirmed: true,
          picks, tiebreaker: Number(tiebreaker),
          ...(pushToken ? { pushToken } : {}),
          updatedAt: serverTimestamp(),
        }, { merge: true });
      });
      if (pushToken) setDoc(doc(db, "pushTokens", pushToken), { name: `${form.firstName} ${form.lastName}`.trim() }, { merge: true }).catch(() => {});
      setCode(c);
      setMsg(`Saved! Your bracket code is ${c} — keep it to make changes before the first kickoff.`);
    } catch (e) {
      setMsg(e.message === "DUPLICATE" ? "That Venmo already has a bracket. Use “Edit your bracket” with your code." : "Save failed: " + e.message);
    } finally {
      setSaving(false);
    }
  }

  async function loadByCode() {
    const c = loadCode.trim(), ln = loadLastName.trim().toLowerCase();
    if (!/^\d{6}$/.test(c) || !ln) { setMsg("Enter your 6-digit code and last name."); return; }
    try {
      const snap = await getDoc(doc(db, "brackets", `${season}_${c}`));
      const d = snap.data();
      if (!d || d.lastNameLower !== ln) { setMsg("Code and last name don't match a bracket."); return; }
      setForm({ firstName: d.firstName, lastName: d.lastName, venmo: d.venmo, venmoConfirmed: !!d.venmoConfirmed });
      setPicks(sanitizePicks(d.picks, seeds));
      setTiebreaker(d.tiebreaker == null ? "" : String(d.tiebreaker));
      setCode(c);
      setShowLoad(false);
      setMsg("Loaded. Make your changes and save.");
    } catch (e) {
      setMsg("Load failed: " + e.message);
    }
  }

  async function openBracket() {
    const lock = firstKickoffMs(events);
    if (!proposed?.ok || !lock) { setMsg("ESPN's bracket isn't complete yet."); return; }
    if (!window.confirm(`Open the CFP bracket?\n\nEntries lock ${etLabel(lock)}.`)) return;
    try {
      await setDoc(doc(db, "config", "cfpBracket"), { year: season, open: true, lockAt: Timestamp.fromMillis(lock), seeds: proposed.seeds, openedAt: serverTimestamp() });
      setMsg("Bracket is open.");
    } catch (e) {
      setMsg("Couldn't open the bracket: " + e.message);
    }
  }

  const adminWrite = async (ref, data) => {
    try { await setDoc(ref, data, { merge: true }); } catch (e) { setMsg("Failed: " + e.message); }
  };

  let body;
  if (cfg === undefined || !season) body = <div style={card}>Loading…</div>;
  else if (!cfg && !isAdmin) body = <div style={card}>The playoff bracket isn’t open yet.</div>;
  else if (!seeds) body = <div style={card}>{espnError || (events ? "The playoff field isn't set yet." : "Loading playoff games…")}</div>;
  else {
    const showForm = accepting || (!cfg && isAdmin);
    body = (
      <>
        <div style={{ ...card, textAlign: "center" }}>
          <div style={{ fontWeight: 800, fontSize: 24 }}>{season} CFP Bracket</div>
          <div style={{ ...muted, marginTop: 6 }}>
            <strong style={{ color: "#f0b429" }}>Separate from the Bowl Pick'em: its own ${CFP_ENTRY_FEE} buy-in and pot.</strong> Winner takes all. Points per correct pick: 1 first round, 2 quarterfinal, 4 semifinal, 8 championship ({MAX_POINTS} possible).
            Ties go to the closest championship total.
          </div>
          {lockMs && <div style={{ fontWeight: 700, marginTop: 8, fontSize: 14 }}>{locked ? "Entries are locked" : cfg.open ? `Entries lock ${etLabel(lockMs)}` : "Entries are closed"}</div>}
          {!!entries.length && <div style={{ marginTop: 6, fontWeight: 800 }}>Pot: ${entries.length * CFP_ENTRY_FEE} 💰 <span style={muted}>({entries.length} bracket{entries.length === 1 ? "" : "s"})</span></div>}
        </div>

        {isAdmin && (
          <div style={{ ...card, borderColor: "#5a4a1f" }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>⚙️ Admin</div>
            {!cfg ? (
              <>
                <div style={{ ...muted, marginBottom: 8 }}>Players can’t see this page’s tab until you open it. The bracket below is a preview from ESPN.</div>
                <button type="button" style={primary} onClick={openBracket}>Open bracket to players</button>
              </>
            ) : (
              <button type="button" style={neutral} disabled={locked} onClick={() => adminWrite(doc(db, "config", "cfpBracket"), { open: !cfg.open })}>
                {locked ? "Locked at kickoff" : cfg.open ? "Close entries" : "Reopen entries"}
              </button>
            )}
          </div>
        )}

        {showForm && (
          <div style={card}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 10 }}>
              <span style={{ fontWeight: 800, fontSize: 16 }}>{code ? "Editing your bracket" : "Fill out your bracket"}</span>
              <button type="button" style={neutral} onClick={() => setShowLoad((v) => !v)}>Edit your bracket</button>
            </div>
            {showLoad && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
                <input style={{ ...input, flex: "1 1 110px", width: "auto" }} inputMode="numeric" placeholder="6-digit code" value={loadCode} onChange={(e) => setLoadCode(e.target.value)} />
                <input style={{ ...input, flex: "1 1 130px", width: "auto" }} placeholder="Last name" value={loadLastName} onChange={(e) => setLoadLastName(e.target.value)} />
                <button type="button" style={primary} onClick={loadByCode}>Load</button>
              </div>
            )}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <input style={input} placeholder="First name" aria-label="First name" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} />
              <input style={input} placeholder="Last name" aria-label="Last name" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
              <input style={{ ...input, gridColumn: "1 / -1" }} placeholder="Venmo @username" aria-label="Venmo" value={form.venmo} onChange={(e) => setForm({ ...form, venmo: e.target.value })} />
            </div>

            <BracketView seeds={seeds} picks={picks} results={results} label={label} bowlName={bowlName} onPick={pick} isMobile={isMobile} />

            <div style={{ marginTop: 16 }}>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>Tiebreaker: total points in the championship game</div>
              <input style={{ ...input, maxWidth: 220 }} inputMode="numeric" aria-label="Championship total points" value={tiebreaker} onChange={(e) => setTiebreaker(e.target.value.replace(/[^\d]/g, ""))} />
            </div>

            {isMobile && !code && (
              <a
                href={`https://venmo.com/ZackSlay?txn=pay&amount=${CFP_ENTRY_FEE}.00&note=${encodeURIComponent("Pick'em CFP Bracket")}`}
                target="_blank" rel="noreferrer"
                style={{ display: "block", textAlign: "center", marginTop: 16, padding: "11px 14px", borderRadius: 12, background: "#3d95ce", color: "#fff", fontWeight: 700, textDecoration: "none" }}
              >
                💸 Pay ${CFP_ENTRY_FEE} on Venmo
              </a>
            )}
            <label style={{ display: "flex", flexDirection: "row", gap: 10, alignItems: "center", marginTop: 14, fontSize: 12.5 }}>
              <input type="checkbox" checked={form.venmoConfirmed} onChange={(e) => setForm({ ...form, venmoConfirmed: e.target.checked })} />
              I confirm I have sent ${CFP_ENTRY_FEE} for the CFP Bracket to @ZackSlay on Venmo
            </label>
            <button type="button" style={{ ...primary, width: "100%", marginTop: 12, opacity: ready && cfg ? 1 : 0.5 }} disabled={!ready || saving || !cfg} onClick={save}>
              {saving ? "Saving…" : code ? "Save changes" : "Submit bracket"}
            </button>
            {!complete && <div style={{ ...muted, marginTop: 6, textAlign: "center" }}>{SLOT_IDS.filter((s) => picks[s]).length} of {SLOT_IDS.length} games picked</div>}
          </div>
        )}
        {msg && <div style={{ ...card, fontSize: 13.5 }}>{msg}</div>}

        {!!cfg && (
          <div style={card}>
            <div style={{ fontWeight: 800, fontSize: 16, marginBottom: 8 }}>{locked ? "Standings" : "Who’s in"}</div>
            {entriesError && <div style={{ color: "#f0596b", fontSize: 13 }}>{entriesError}</div>}
            {!ranked.length && !entriesError && <div style={muted}>No brackets yet.</div>}
            {!locked && !!ranked.length && <div style={{ ...muted, marginBottom: 8 }}>Brackets stay hidden until the first kickoff.</div>}
            {ranked.map((r, i) => {
              const canView = locked || isAdmin;
              return (
                <div key={r.docId} style={{ borderTop: i ? "1px solid #1f2a44" : "none", padding: "8px 0" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      disabled={!canView}
                      onClick={() => setOpen(open === r.docId ? null : r.docId)}
                      style={{ flex: 1, minWidth: 0, textAlign: "left", background: "transparent", border: 0, padding: 0, color: "#eef2ff", cursor: canView ? "pointer" : "default" }}
                    >
                      <div style={{ fontWeight: 700, fontSize: 14 }}>{r.isWinner ? "🏆 " : locked ? `${i + 1}. ` : ""}{r.firstName} {r.lastName}</div>
                      {locked && r.picks?.final && (
                        <div style={{ ...muted, textDecoration: r.eliminatedTeams.has(r.picks.final) ? "line-through" : "none" }}>Champion: {label(r.picks.final)}</div>
                      )}
                    </button>
                    {locked && (
                      <div style={{ textAlign: "right" }}>
                        <div style={{ fontWeight: 800 }}>{r.points} pts</div>
                        <div style={muted}>max {r.max}</div>
                      </div>
                    )}
                    {isAdmin && (
                      <button type="button" style={{ ...neutral, padding: "4px 10px", fontSize: 12, color: r.paid ? "#22c55e" : "#f0b429" }} onClick={() => adminWrite(doc(db, "brackets", r.docId), { paid: !r.paid })}>
                        {r.paid ? "Paid" : "Unpaid"}
                      </button>
                    )}
                  </div>
                  {open === r.docId && canView && (
                    <>
                      <BracketView seeds={seeds} picks={r.picks || {}} results={results} label={label} bowlName={bowlName} isMobile={isMobile} />
                      <div style={{ ...muted, marginTop: 8 }}>Tiebreaker guess: {r.tiebreaker}</div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </>
    );
  }

  return (
    <div style={{ maxWidth: isMobile ? 720 : 1040, margin: "0 auto", padding: isMobile ? 12 : 24 }}>
      {header}
      {body}
    </div>
  );
}
