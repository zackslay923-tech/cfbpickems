import React, { useEffect, useMemo, useState } from "react";
import { collection, doc, onSnapshot, query, where, getDoc, setDoc, runTransaction, serverTimestamp, Timestamp } from "firebase/firestore";
import { db } from "../firebase";
import TeamLogo from "./TeamLogo";
import {
  SLOTS, SLOT_IDS, ROUNDS, ROUND_POINTS, MAX_POINTS, CFP_ENTRY_FEE,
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

function TeamButton({ team, seed, label, selected, disabled, mark, score, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || !team}
      aria-pressed={selected}
      style={{
        display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left",
        padding: "8px 10px", borderRadius: 10, color: "#eef2ff", cursor: disabled || !team ? "default" : "pointer",
        background: selected ? "rgba(59,130,246,0.22)" : "#0e1524",
        border: selected ? "2px solid #3b82f6" : "2px solid transparent",
      }}
    >
      <span style={{ width: 20, fontSize: 11, color: "#9aa4c7", textAlign: "right", flexShrink: 0 }}>{seed || ""}</span>
      <span style={{ width: 30, height: 30, flexShrink: 0 }}>{team ? <TeamLogo school={team} size={30} /> : null}</span>
      <span style={{ flex: 1, minWidth: 0, fontWeight: 700, fontSize: 13.5, opacity: team ? 1 : 0.5 }}>{team ? label(team) : "Pick the earlier game"}</span>
      {score != null && <span style={{ fontWeight: 800, fontSize: 14 }}>{score}</span>}
      {mark && <span aria-label={mark === "✓" ? "correct" : "wrong"} style={{ fontWeight: 800, color: mark === "✓" ? "#22c55e" : "#f0596b" }}>{mark}</span>}
    </button>
  );
}

// `picks` drives which teams appear in later rounds; with onPick it's the
// entry form, without it a read-only view marked against real results.
function BracketView({ seeds, picks, results, label, bowlName, onPick }) {
  const seedOf = useMemo(() => new Map(Object.entries(seeds).map(([s, n]) => [n, s])), [seeds]);
  return ROUNDS.map((round) => (
    <section key={round.key} style={{ marginTop: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 8 }}>
        <span style={{ fontWeight: 800, fontSize: 15 }}>{round.title}</span>
        <span style={muted}>{ROUND_POINTS[round.key]} pt{ROUND_POINTS[round.key] === 1 ? "" : "s"} each</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 10 }}>
        {SLOT_IDS.filter((s) => SLOTS[s].round === round.key).map((slot) => {
          const game = results.games[slot];
          const teams = teamsFor(slot, seeds, picks);
          const winner = results.winners[slot];
          return (
            <div key={slot} data-slot={slot} style={{ border: "1px dashed #2a3655", borderRadius: 12, padding: 8 }}>
              {game && (
                <div style={{ textAlign: "center", marginBottom: 6, lineHeight: 1.35 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: "#f0b429" }}>{bowlName(game.bowl)}</div>
                  <div style={{ fontSize: 11, color: game.state === "live" ? "#f0596b" : "#7d8ab8" }}>
                    {game.state === "pre" ? etLabel(game.kickoffMs) : game.detail}
                  </div>
                </div>
              )}
              {!game && slot.startsWith("sf") && <div style={{ textAlign: "center", marginBottom: 6, fontSize: 11.5, fontWeight: 700, color: "#f0b429" }}>CFP Semifinal</div>}
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {teams.map((team, i) => {
                  const selected = !!team && picks[slot] === team;
                  const mark = !onPick && selected && winner ? (winner === team ? "✓" : "✗") : null;
                  return (
                    <TeamButton
                      key={team || i}
                      team={team}
                      seed={seedOf.get(team)}
                      label={label}
                      selected={selected}
                      disabled={!onPick}
                      mark={mark}
                      onClick={() => onPick?.(slot, team)}
                    />
                  );
                })}
              </div>
              {!onPick && winner && !teams.includes(winner) && <div style={{ ...muted, marginTop: 6, textAlign: "center" }}>Won by {label(winner)}</div>}
            </div>
          );
        })}
      </div>
    </section>
  ));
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
          updatedAt: serverTimestamp(),
        }, { merge: true });
      });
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

            <BracketView seeds={seeds} picks={picks} results={results} label={label} bowlName={bowlName} onPick={pick} />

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
                      <BracketView seeds={seeds} picks={r.picks || {}} results={results} label={label} bowlName={bowlName} />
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
    <div style={{ maxWidth: 720, margin: "0 auto", padding: isMobile ? 12 : 24 }}>
      {header}
      {body}
    </div>
  );
}
