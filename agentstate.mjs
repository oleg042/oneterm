/* The hook-vs-pane decision, extracted so tests run the code that ships.
 *
 * This logic has been wrong twice, in opposite directions, on the same evening:
 *   1. Treating Stop as authoritative pinned a session to "idle" while it ran
 *      visibly for nine minutes — because UserPromptSubmit is NOT the only way
 *      a turn begins (auto mode, /goal loops, resumed work all start turns with
 *      no human prompt).
 *   2. Keying state on the tmux session rather than the Claude process let two
 *      `claude` instances in one tmux session clobber each other's status.
 * Both were found by a human noticing a wrong dot, which is the worst way to
 * find anything. Hence: pure functions, and a test per failure.
 *
 * Persistence and timers stay in server.mjs; nothing here touches the clock
 * except through an injected `now`. */

import { CONV_ID } from './branch.mjs'

/* An agent that dies without firing Stop — killed, crashed, or replaced —
 * leaves working=true behind forever, and because working is ANY agent, one
 * dead bucket pins the whole session busy. Observed in the wild within minutes
 * of shipping: a legacy bucket produced "[hook] stop working=1", a stop event
 * that left the session running. Long turns genuinely go quiet for 40+ minutes
 * with no events at all, so this has to be far longer than a turn, not shorter
 * than one. */
export const AGENT_TTL_MS = 4 * 60 * 60 * 1000

/* If the hook said "working" and the pane has looked idle for this long, the
 * stop event was probably lost — the host is restartable, and a Stop fired
 * while it was down goes nowhere. Fall back to the pane rather than pin a
 * session busy forever. Generous, because real turns pass 40 minutes. */
export const MISSED_STOP_MS = 60_000

/* Claude Code's own verdict on itself. Every interactive claude (2.1.3xx)
 * keeps a registry entry at ~/.claude/sessions/<pid>.json and rewrites it on
 * every status change — the same file `claude agents --json` reads. status is
 * "busy" while a turn runs OR a delegated background agent is alive, "shell"
 * while only a background shell is, "waiting" when blocked on a prompt, and
 * "idle" otherwise. The entry also names the tmux pane it was started in.
 *
 * Why the pane is not enough: Claude Code draws "Waiting for N background
 * agents to finish" only when the pending count CHANGES between two turn ends
 * (a turn_duration whose counts equal the previous one's is dropped unless a
 * human prompt came between). A /goal loop or an agent hand-back starts turns
 * with no human prompt, so after the first such turn the line is gone for the
 * agent's whole life. Observed 2026-10-26: Stop at 10:07, a review agent
 * running on to 10:30, the rail idle throughout — and this file saying busy
 * since 09:36.
 *
 * Trust rules, each a guard against a stale file:
 *   - the pid comes from the LIVE process table and must match the entry;
 *   - the entry must name the tab's own tmux session — a pid reused by a
 *     claude in another tab, or a file left behind by a dead one, is not ours;
 *   - an unknown status word is no verdict.
 * Within those, staleness is bounded by the process: a crash leaves a file,
 * but a dead pid is never looked up. */
export const REGISTRY_STATUSES = new Set(['busy', 'shell', 'idle', 'waiting'])
export const REGISTRY_WORKING  = new Set(['busy', 'shell'])

/** The registry's status for THIS tab's claude, or undefined when the entry
 * is missing, malformed, or belongs to some other claude. */
export function registryStatus(entry, who) {
  if (!ownEntry(entry, who)) return undefined
  return REGISTRY_STATUSES.has(entry.status) ? entry.status : undefined
}

/** The conversation THIS tab's claude says it is in, from the same entry under
 * the same trust rules — what the rail's copy button puts on the clipboard.
 * It is the live process's own answer, so it is right before the first
 * message too, when a fresh branch has no transcript on disk to be named by.
 * Exactly the minted shape or undefined: the value ends up pasted into a
 * `claude --resume`, so garbage is no id rather than something to try. */
export function registrySessionId(entry, who) {
  if (!ownEntry(entry, who)) return undefined
  return typeof entry.sessionId === 'string' && CONV_ID.test(entry.sessionId)
    ? entry.sessionId : undefined
}

function ownEntry(entry, { pid, tmux }) {
  if (!entry || typeof entry !== 'object') return false
  // A real pid on both sides: undefined === undefined is not a match.
  if (!Number.isInteger(pid) || entry.pid !== pid) return false
  // "session:@window.%pane" — tmux forbids ':' in a session name, so the
  // first field is exactly the session.
  return typeof entry.tmux === 'string' && entry.tmux.split(':')[0] === tmux
}

/** Working if ANY live agent in the session is working. undefined = never heard. */
export function hookWorking(entry, now = Date.now(), ttlMs = AGENT_TTL_MS) {
  const agents = entry?.agents
  if (!agents) return undefined
  const states = Object.values(agents)
    .filter(a => a && (a.at === undefined || now - a.at < ttlMs))
    .map(a => a.working)
    .filter(w => w !== undefined)
  if (!states.length) return undefined
  return states.some(Boolean)
}

/* The newest rate-limit reading of ONE account ('' is the main login).
 *
 * The windows belong to the account, not the session, and a session only
 * reports them when it re-renders, so per-session values are snapshots from
 * different moments. Newest wins, but only among sessions on the same account:
 * two accounts have two quotas, and one must never be shown as the other. */
export function freshestLimits(entries, account, now = Date.now()) {
  /* Merged PER WINDOW, not per report. Claude Code omits a window entirely
     when it has just rolled over — three sessions here reported seven_day
     alone right after the 5-hour reset — so taking one session's object
     wholesale made the 5h meter vanish for every tab the moment one of those
     reports happened to be the newest. A report that is silent about a window
     is not evidence that the window is gone. */
  const out = {}
  const at = {}
  for (const v of entries) {
    if ((v?.limitsAccount ?? '') !== account) continue
    const seen = v?.limitsAt ?? 0
    for (const [k, w] of Object.entries(v?.limits ?? {})) {
      if (seen >= (at[k] ?? -1)) { out[k] = w; at[k] = seen }
    }
  }
  /* A window whose reset time has passed is obsolete by definition: the window
     rolled over and this number describes the previous one. Drop it rather
     than show a stale bar, and let the next report re-establish it. */
  for (const [k, w] of Object.entries(out)) {
    if (w?.resets && w.resets * 1000 < now) delete out[k]
  }
  return Object.keys(out).length ? out : undefined
}

/** Fold one hook event into a session entry. Returns the entry, mutated. */
export function applyEvent(entry, { action, claudeSession, transcript, model, ctxPct, ctxSize,
                                    limits, account },
                           now = Date.now()) {
  entry ??= { agents: {} }
  entry.agents ??= {}

  /* Context, model and the account's rate-limit windows come from the STATUS
     LINE, which Claude Code re-renders constantly and which reports the numbers
     it computed itself. Record them before the gate below, because they are
     worth having from any event that carries them.

     limits are account-wide, so they are stamped with their own timestamp
     rather than sharing entry.at (which a status report must never touch).
     Storing them per session and SHOWING them per session are different
     things: each session only reports when it re-renders, so per-session
     display meant every tab showed a snapshot from a different moment and the
     weekly number changed as you switched tabs. The server picks the freshest
     across the sessions of one account — see freshestLimits. */
  if (model !== undefined) entry.model = model
  if (ctxPct !== undefined) entry.ctxPct = ctxPct
  if (ctxSize) entry.ctxSize = ctxSize
  if (limits && Object.keys(limits).length) {
    entry.limits = limits; entry.limitsAt = now; entry.limitsAccount = account || ''
  }

  /* A status report is the status line talking, not the agent. It says nothing
     about whether a turn is running, and it arrives whether or not anything is
     happening. Letting it reach the bookkeeping below would refresh a dead
     agent's TTL forever — the exact failure AGENT_TTL_MS exists to end — and
     stamp entry.at on a session nobody has touched in hours. */
  if (action === 'status') return entry

  entry.at = now
  if (transcript) entry.transcript = transcript
  // ONETERM_SESSION is stamped on the TMUX session, so every pane, window and
  // subprocess inside it inherits the same id. Bucket by the Claude session so
  // a second `claude` — another window, or one a script shelled out to —
  // cannot declare the first one finished. No id means python3 was missing and
  // we only got id+action; bucket those together rather than drop the event.
  const key = claudeSession || '_'
  /* The '_' bucket only exists when python3 was unavailable, or as migrated
     state from before agents were tracked separately. The moment a real Claude
     session id shows up for this session, '_' can only be stale — and a stale
     bucket stuck on working=true pins the session busy through the OR above. */
  if (claudeSession && entry.agents._) delete entry.agents._
  /* SessionEnd: that claude is gone — exited, /clear'd into a new session id,
     or logged out. Its bucket can only be stale from here, and a stale bucket
     left on working=true pins the session busy through the OR in hookWorking. */
  if (action === 'end') { delete entry.agents[key]; return pruneAgents(entry, now) }
  const agent = (entry.agents[key] ??= {})
  agent.at = now
  if (action === 'start') agent.working = true
  else if (action === 'stop') agent.working = false
  /* 'session' carries no working state — it only links our id to Claude's.
     'progress' (PreCompact, PostCompact) says only "this turn is still alive":
     it keeps the bucket fresh, and the server takes it as the sign of life
     that restarts the missed-Stop clock. A manual /compact fires it with no
     turn running, which is why it must never set working itself. */
  return pruneAgents(entry, now)
}

/* Buckets past the TTL were already ignored by hookWorking, but nothing ever
 * deleted them — two from a nested claude that died mid-turn sat on
 * working=true in agent-state.json for 8.7 days. Ignored is not gone: they
 * cost a line in every [hook] log ("(4 agents)") and were one clock skew away
 * from counting again. */
export function pruneAgents(entry, now = Date.now(), ttlMs = AGENT_TTL_MS) {
  for (const [k, a] of Object.entries(entry?.agents ?? {})) {
    if (a?.at !== undefined && now - a.at >= ttlMs) delete entry.agents[k]
  }
  return entry
}

/**
 * The SHELL rule: with no run marker to read, "the pane changed since the last
 * poll" is the signal. Returns whether this poll arms the working latch.
 *
 * Not on the alternate screen. A fullscreen program — less, vim, htop, Claude
 * Code's own renderer — redraws when you scroll or page through it, and that
 * read as work: paging a long file for 4.5s rang "done" for a tab that never
 * ran anything. Nor on the poll where the alternate screen was entered or
 * left, because the swap itself rewrites the whole pane.
 */
export function tailDiffArms({ prev, tail, settling, alt, prevAlt }) {
  if (settling || prev === undefined || prev === tail) return false
  if (alt || prevAlt) return false
  return true
}

/**
 * Decide whether a session is working.
 *
 * THE RULE: the hook and the registry may only ever ADD "working". Neither
 * can veto the pane. An event is proof that something happened, never proof
 * that nothing is; a registry "idle" is one more opinion, not a veto.
 *
 * registry is Claude Code's own status for this tab (registryStatus above):
 * 'busy' or 'shell' is work, whatever the hook or the pane say. That is what
 * covers a background agent behind an idle prompt — the pane shows nothing
 * and the hook has already said stop.
 *
 * endedBy says, for a session that is NOT working, what says so — because the
 * page rings "done" on that edge, and only some answers are evidence:
 *   'stop'  — Claude Code's Stop hook fired. A fact.
 *   'pane'  — no hook to go on (a shell, or a session predating the install);
 *             the screen is all there is, as it always was.
 *   'stale' — the hook said a turn started, nothing said it ended, and the
 *             pane has shown no marker for missedStopMs. A GUESS that the Stop
 *             was lost. Right after an Esc (which fires no Stop) or a host
 *             restart; wrong whenever a live turn draws something the
 *             patterns do not know — which rang "done" mid-compaction
 *             (2026-10-14). The page goes idle on it but stays silent.
 */
export function decideWorking({ hook, registry, paneWorking, regexWorking, quietSince,
                                now = Date.now(), missedStopMs = MISSED_STOP_MS }) {
  const busy = REGISTRY_WORKING.has(registry)
  if (hook === true) {
    if (paneWorking || regexWorking) {
      return { working: true, from: 'hook', why: 'hook:working', quietSince: null, latched: false, endedBy: null }
    }
    // Hook says running, pane says nothing — but the registry says busy. A
    // fact, so the missed-Stop clock below never starts on it.
    if (busy) {
      return { working: true, from: 'registry', why: `registry:${registry} (hook start, pane quiet)`,
               quietSince: null, latched: false, endedBy: null }
    }
    // Hook says running, pane says nothing. Usually a quiet moment mid-turn —
    // but a Stop fired while the host was restarting is gone for good, so
    // after missedStopMs stop believing it rather than pin the session busy.
    const since = quietSince ?? now
    if (now - since > missedStopMs) {
      return { working: regexWorking, from: 'regex', why: 'regex — hook start looks stale', quietSince: since,
               latched: true, endedBy: 'stale' }
    }
    return { working: true, from: 'hook', why: 'hook:working (pane quiet)', quietSince: since, latched: false,
             endedBy: null }
  }
  // Stopped, or never heard from — but Claude Code's own registry says busy:
  // a background agent or shell behind an idle prompt (the 2026-10-26 bug).
  if (busy) {
    return { working: true, from: 'registry', why: `registry:${registry} — background work behind an idle prompt`,
             quietSince: null, latched: false, endedBy: null }
  }
  // Stopped, or never heard from: the PANE decides. This branch is the escape
  // hatch whose absence caused failure (1) above.
  return {
    working: regexWorking,
    from: 'regex',
    why: hook === false
      ? (regexWorking ? 'pane — turn began with no prompt' : 'hook:stopped')
      : undefined,
    quietSince: null,
    latched: true,
    endedBy: hook === false ? 'stop' : 'pane',
  }
}
