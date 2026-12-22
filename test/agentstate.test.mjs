#!/usr/bin/env node
/* The hook/pane state machine. Every case here is a bug that actually reached
 * the user, or the exact thing a reviewer said would.
 *   node test/agentstate.test.mjs */
import { hookWorking, applyEvent, decideWorking, pruneAgents, tailDiffArms,
         registryStatus, registrySessionId, freshestLimits, AGENT_TTL_MS } from '../agentstate.mjs'

let pass = 0, fail = 0
const ok  = m => { pass++; console.log(`  \x1b[32m✓\x1b[0m ${m}`) }
const bad = m => { fail++; console.log(`  \x1b[31m✗\x1b[0m ${m}`) }
const is  = (got, want, m) => got === want ? ok(m) : bad(`${m} — expected ${want}, got ${got}`)
const MS = 60_000
const decide = o => decideWorking({ missedStopMs: MS, ...o })

console.log('\n1. aggregation across agents in one tmux session')
{
  is(hookWorking(undefined), undefined, 'never heard from → undefined')
  is(hookWorking({ agents: {} }), undefined, 'a session event alone → still undefined')
  is(hookWorking({ agents: { a: { working: true } } }), true, 'one working agent → true')
  is(hookWorking({ agents: { a: { working: false } } }), false, 'one stopped agent → false')
  is(hookWorking({ agents: { a: { working: true }, b: { working: false } } }), true,
     'THE CLOBBER BUG: one agent stops while another runs → still working')
  is(hookWorking({ agents: { a: { working: false }, b: { working: false } } }), false,
     'all agents stopped → false')
}

console.log('\n1b. stale agents cannot pin a session busy')
{
  const HOUR = 3600_000, now = 10 * HOUR
  is(hookWorking({ agents: { dead: { working: true, at: now - 5 * HOUR } } }, now), undefined,
     'an agent that died 5h ago without a Stop is ignored entirely')
  is(hookWorking({ agents: { dead: { working: true, at: now - 5 * HOUR },
                             live: { working: false, at: now } } }, now), false,
     'a dead working bucket cannot outvote the live stopped one')
  is(hookWorking({ agents: { slow: { working: true, at: now - 40 * 60_000 } } }, now), true,
     'a genuinely long turn (40m, no events) is still trusted')

  // THE OBSERVED BUG: legacy '_' bucket + a real claude session
  const e = { agents: { _: { working: true, at: now } } }
  applyEvent(e, { action: 'stop', claudeSession: 'real-1' }, now)
  is(Object.keys(e.agents).join(','), 'real-1',
     "a real claude id retires the '_' bucket rather than living alongside it")
  is(hookWorking(e, now), false,
     'so a stop actually means stopped — this logged "stop working=1" in the wild')
}

console.log('\n2. folding events')
{
  const e = applyEvent(undefined, { action: 'session', claudeSession: 's1' }, 1000)
  is(hookWorking(e, 1000), undefined, 'SessionStart carries no working state')
  applyEvent(e, { action: 'start', claudeSession: 's1' }, 2000)
  is(hookWorking(e, 2000), true, 'start → working')
  applyEvent(e, { action: 'stop', claudeSession: 's1' }, 3000)
  is(hookWorking(e, 3000), false, 'stop → not working')

  // second claude in the same tmux session
  applyEvent(e, { action: 'start', claudeSession: 's2' }, 4000)
  is(hookWorking(e, 4000), true, 'a second agent starting revives the session')
  applyEvent(e, { action: 'stop', claudeSession: 's1' }, 5000)
  is(hookWorking(e, 5000), true, "the first agent stopping AGAIN cannot end the second's turn")
  applyEvent(e, { action: 'stop', claudeSession: 's2' }, 6000)
  is(hookWorking(e, 6000), false, 'both stopped → false')

  const noPy = applyEvent(undefined, { action: 'start' }, 1000)
  is(hookWorking(noPy, 1000), true, 'an event with no claudeSession (no python3) still counts')
}

console.log('\n3. THE REPORTED BUG — a turn that begins with no human prompt')
/* oneawaybuild ran visibly for nine minutes showing "Orchestrating… (11m 56s)"
   while the rail said idle, because its last event was Stop and Stop was being
   treated as authoritative. Auto mode and /goal start turns with no
   UserPromptSubmit, so no start event ever arrives. */
{
  const d = decide({ hook: false, paneWorking: true, regexWorking: true })
  is(d.working, true, 'hook says stopped but the pane shows a spinner → WORKING')
  is(d.from, 'regex', 'and the decision is credited to the pane, not the hook')
  is(d.why, 'pane — turn began with no prompt', 'the log says why')
}

console.log('\n4. what Stop is still good for')
{
  const d = decide({ hook: false, paneWorking: false, regexWorking: false })
  is(d.working, false, 'hook stopped + pane quiet → not working')
  is(d.why, 'hook:stopped', 'attributed to the hook')
}

console.log('\n5. hook says working')
{
  is(decide({ hook: true, paneWorking: true, regexWorking: true }).working, true,
     'both agree → working')
  is(decide({ hook: true, paneWorking: false, regexWorking: false }).working, true,
     'pane momentarily quiet mid-turn → still working (this is the sub-agent gap)')
  is(decide({ hook: true, paneWorking: false, regexWorking: false }).latched, false,
     'and no latch is applied, because an event needs no blink tolerance')
}

console.log('\n6. a Stop lost while the host was restarting')
{
  const t0 = 100_000
  const a = decide({ hook: true, paneWorking: false, regexWorking: false, quietSince: null, now: t0 })
  is(a.working, true, 'first quiet poll → still trusts the hook')
  is(a.quietSince, t0, 'and starts the clock')
  const b = decide({ hook: true, paneWorking: false, regexWorking: false, quietSince: t0, now: t0 + MS - 1 })
  is(b.working, true, 'just inside the window → still trusts it')
  const c = decide({ hook: true, paneWorking: false, regexWorking: false, quietSince: t0, now: t0 + MS + 1 })
  is(c.working, false, 'past the window → stops believing a start that never ended')
  is(c.from, 'regex', 'and hands the decision back to the pane')
}

console.log('\n7. no hook at all (a session predating the install)')
{
  is(decide({ hook: undefined, paneWorking: true, regexWorking: true }).working, true,
     'pure regex still works')
  is(decide({ hook: undefined, paneWorking: false, regexWorking: false }).working, false,
     'and still goes idle')
  is(decide({ hook: undefined, paneWorking: false, regexWorking: false }).from, 'regex',
     'credited to the pane')
}

console.log('\n8. the hook can never veto the pane (the invariant, exhaustively)')
{
  let violations = 0
  for (const hook of [true, false, undefined])
    for (const regexWorking of [true, false])
      for (const paneWorking of [true, false]) {
        const d = decide({ hook, paneWorking, regexWorking })
        // If the pane says a turn is running, the answer must never be "idle".
        if (regexWorking && !d.working) violations++
      }
  is(violations, 0, 'across all 12 combinations, a live pane is never reported idle')
}

console.log('\n9. status reports carry data without pretending to be turn boundaries')
{
  // The status line re-renders constantly and knows nothing about turns.
  const e = applyEvent(undefined, { action: 'status', model: 'Fable 5.1', ctxPct: 81,
                                    ctxSize: 1_000_000 }, 1000)
  is(e.model, 'Fable 5.1', 'model is recorded')
  is(e.ctxPct, 81, 'context percent is recorded')
  is(e.ctxSize, 1_000_000, 'window size is recorded')
  is(Object.keys(e.agents).length, 0, 'no agent bucket is invented for a status report')
  is(e.at, undefined, 'and entry.at is NOT stamped — nothing happened')
  is(hookWorking(e), undefined, 'a status report never implies a working state')

  // THE TRAP: status events arrive whether or not anything is running. If they
  // refreshed an agent's timestamp, AGENT_TTL_MS could never expire a dead
  // agent and the session would read busy forever.
  const live = { at: 1000, agents: { a: { working: true, at: 1000 } } }
  applyEvent(live, { action: 'status', ctxPct: 50 }, 5_000_000)
  is(live.agents.a.at, 1000, 'a dead agent\'s TTL clock is not refreshed by a status report')
  is(live.at, 1000, 'nor is the session\'s own timestamp')
  is(live.ctxPct, 50, 'but the number still lands')

  // A real event still behaves exactly as before.
  const t = applyEvent(live, { action: 'stop', claudeSession: 'a' }, 6000)
  is(t.agents.a.working, false, 'a real stop still stops the agent')
  is(t.at, 6000, 'and still stamps the session')

  // Absent fields must not blank out what we already knew.
  applyEvent(live, { action: 'start', claudeSession: 'a' }, 7000)
  is(live.ctxPct, 50, 'an event with no context data leaves the last reading alone')
  is(live.model, undefined, 'and never invents one')
}

console.log('\n10. rate-limit windows are stamped so the freshest can win')
{
  /* These belong to the ACCOUNT, not the session, but they only arrive when a
     session re-renders — so each session holds a snapshot from a different
     moment. Showing each its own made the weekly number change as you switched
     tabs. The stamp is what lets the server pick the newest for everyone. */
  const a = applyEvent(undefined, { action: 'status', ctxPct: 1,
                                    limits: { seven_day: { pct: 67, resets: 9 } } }, 1000)
  const b = applyEvent(undefined, { action: 'status', ctxPct: 1,
                                    limits: { seven_day: { pct: 71, resets: 9 } } }, 2000)
  is(a.limitsAt, 1000, 'the older reading carries its own timestamp')
  is(b.limitsAt, 2000, 'and so does the newer one')
  is(a.at, undefined, 'stamping limits still does not stamp the session')

  const freshest = [a, b].reduce((m, e) => (e.limitsAt ?? 0) > (m.limitsAt ?? 0) ? e : m)
  is(freshest.limits.seven_day.pct, 71, 'newest reading wins across sessions')

  // An event carrying no limits must not wipe the ones we have.
  applyEvent(b, { action: 'status', ctxPct: 2 }, 3000)
  is(b.limits.seven_day.pct, 71, 'a status report without limits leaves them alone')
  is(b.limitsAt, 2000, 'and does not re-stamp them as fresh')
}

console.log('\n11. the events added after a compaction read as an ended turn')
{
  const e = applyEvent(undefined, { action: 'start', claudeSession: 's1' }, 1000)
  applyEvent(e, { action: 'progress', claudeSession: 's1' }, 2000)
  is(hookWorking(e, 2000), true, 'PreCompact mid-turn leaves the turn running')
  is(e.agents.s1.at, 2000, 'and keeps its bucket fresh')
  const idle = applyEvent(undefined, { action: 'stop', claudeSession: 's1' }, 1000)
  applyEvent(idle, { action: 'progress', claudeSession: 's1' }, 2000)
  is(hookWorking(idle, 2000), false, 'a manual /compact on an idle session does NOT start a turn')

  applyEvent(e, { action: 'start', claudeSession: 's2' }, 3000)
  applyEvent(e, { action: 'end', claudeSession: 's2' }, 4000)
  is(Object.keys(e.agents).join(','), 's1', 'SessionEnd forgets exactly that claude')
  applyEvent(e, { action: 'end', claudeSession: 's1' }, 5000)
  is(hookWorking(e, 5000), undefined,
     'the last claude exiting mid-turn hands the session back to the pane — never pinned busy')
}

console.log('\n12. dead buckets are deleted, not just ignored')
{
  const HOUR = 3600_000, now = 300 * HOUR
  // The shape found in agent-state.json: two working buckets 8.7 days old.
  const e = { agents: { dead1: { working: true, at: now - 209 * HOUR },
                        dead2: { working: true, at: now - 209 * HOUR },
                        live:  { working: false, at: now - 60_000 } } }
  pruneAgents(e, now)
  is(Object.keys(e.agents).join(','), 'live', 'pruning drops the expired buckets and keeps the live one')
  const f = { agents: { dead: { working: true, at: 0 } } }
  applyEvent(f, { action: 'stop', claudeSession: 'next' }, AGENT_TTL_MS + 1)
  is(Object.keys(f.agents).join(','), 'next', 'any event clears expired siblings as it lands')
  const g = { agents: { slow: { working: true, at: now - 40 * 60_000 } } }
  pruneAgents(g, now)
  is(hookWorking(g, now), true, 'a 40-minute quiet turn is NOT pruned')
}

console.log('\n13. the shell rule: a changed pane is work, except on a fullscreen screen')
{
  const base = { prev: 'a', tail: 'b', settling: false, alt: false, prevAlt: false }
  is(tailDiffArms(base), true, 'output in a plain shell arms the latch')
  is(tailDiffArms({ ...base, tail: 'a' }), false, 'an unchanged pane does not')
  is(tailDiffArms({ ...base, prev: undefined }), false, 'the first sight is a baseline, not work')
  is(tailDiffArms({ ...base, settling: true }), false, 'nor a reflow while settling')
  is(tailDiffArms({ ...base, alt: true, prevAlt: true }), false,
     'THE REPORTED BUG: scrolling a fullscreen program (Claude, less, vim) is not work')
  is(tailDiffArms({ ...base, alt: true }), false, 'entering the alternate screen is not work')
  is(tailDiffArms({ ...base, prevAlt: true }), false, 'leaving it (quitting less) is not work')
}

console.log('\n14. what says it ended — the page only chimes on evidence')
{
  const t0 = 100_000
  const stale = decide({ hook: true, paneWorking: false, regexWorking: false, quietSince: t0, now: t0 + MS + 1 })
  is(stale.endedBy, 'stale', 'THE REPORTED BUG: giving up on a Stop is labelled a guess, not an ending')
  is(decide({ hook: false, paneWorking: false, regexWorking: false }).endedBy, 'stop',
     "Claude's own Stop is evidence")
  is(decide({ hook: undefined, paneWorking: false, regexWorking: false }).endedBy, 'pane',
     'a tab with no hook keeps chiming off its screen, as before')
  const quiet = decide({ hook: true, paneWorking: false, regexWorking: false, quietSince: t0, now: t0 + 1 })
  is(quiet.working && quiet.endedBy === null, true, 'a quiet moment inside the window is still working, no ending')

  // Exhaustively: 'stale' can only come from a hook that said start and never stop.
  let leaks = 0
  for (const hook of [true, false, undefined])
    for (const regexWorking of [true, false])
      for (const now of [t0 + 1, t0 + MS + 1]) {
        const d = decide({ hook, paneWorking: regexWorking, regexWorking, quietSince: t0, now })
        if (d.endedBy === 'stale' && hook !== true) leaks++
        if (!d.working && !['stop', 'pane', 'stale'].includes(d.endedBy)) leaks++
      }
  is(leaks, 0, "every idle answer names its evidence, and only a hook start can be 'stale'")
}

console.log('\n15. THE REPORTED BUG — a background agent behind an idle prompt (2026-10-26)')
/* OAbot: the main turn ended (Stop fired at 10:07), a review agent ran on for
   twenty minutes, and the rail read idle. Claude Code draws "Waiting for 1
   background agent to finish" only when the pending count CHANGES between two
   turn ends, and the turns after the one that spawned the agent were /goal
   check-ins with the same count — so the one line it drew had scrolled off,
   every foreground pattern missed, and the hook had said stop. What Claude Code
   does keep current is its own registry, ~/.claude/sessions/<pid>.json: that
   file said status "busy" the whole time, because a delegated agent counts. */
{
  // The real entry, trimmed. The tmux field is what ties it to a tab.
  const entry = { pid: 67939, sessionId: 'fc4f94d4-7629-4b0c-a756-dcadf87f9fde',
                  kind: 'interactive', status: 'busy', statusUpdatedAt: 1792996594011,
                  tmux: 'oneterm_smvebagvj:@16.%16' }
  const ours = { pid: 67939, tmux: 'oneterm_smvebagvj' }
  is(registryStatus(entry, ours), 'busy', 'our claude\'s registry entry says busy')
  is(registryStatus({ ...entry, status: 'shell' }, ours), 'shell', 'a background shell reads as shell')
  is(registryStatus({ ...entry, status: 'idle' }, ours), 'idle', 'idle is idle')
  is(registryStatus({ ...entry, status: 'waiting' }, ours), 'waiting', 'blocked on a prompt is waiting')
  is(registryStatus({ ...entry, tmux: 'oneterm_other:@1.%1' }, ours), undefined,
     'a file naming ANOTHER tab is not ours — a reused pid, or a claude that moved')
  is(registryStatus({ ...entry, tmux: undefined }, ours), undefined,
     'no pane recorded → cannot be tied to a tab → no opinion')
  is(registryStatus({ ...entry, pid: 1 }, ours), undefined, 'a pid that does not match its own file is ignored')
  is(registryStatus({ ...entry, status: 'bogus' }, ours), undefined, 'an unknown status word is not a verdict')
  is(registryStatus(undefined, ours), undefined, 'no file (an older Claude Code) → no opinion')
  is(registryStatus('garbage', ours), undefined, 'garbage → no opinion')

  const d = decide({ hook: false, paneWorking: false, regexWorking: false, registry: 'busy' })
  is(d.working, true, 'hook stopped + pane quiet + registry busy → WORKING')
  is(d.from, 'registry', 'credited to the registry')
  is(d.why, 'registry:busy — background work behind an idle prompt', 'the log says why')
  is(d.endedBy, null, 'nothing ended')
  is(d.latched, false, 'a fact needs no blink tolerance')
  is(decide({ hook: undefined, paneWorking: false, regexWorking: false, registry: 'shell' }).working, true,
     'a background shell behind an idle prompt, with no hook at all')
  const idle = decide({ hook: false, paneWorking: false, regexWorking: false, registry: 'idle' })
  is(idle.working, false, 'registry idle changes nothing')
  is(idle.why, 'hook:stopped', 'and takes no credit')
  is(decide({ hook: false, paneWorking: false, regexWorking: false, registry: 'waiting' }).working, false,
     'waiting on you is not working')

  // A hook start with a quiet pane gives up after missedStopMs — unless the
  // registry says the session is busy, which is a fact, not a guess.
  const t0 = 100_000
  const s = decide({ hook: true, paneWorking: false, regexWorking: false, quietSince: t0,
                     now: t0 + MS + 1, registry: 'busy' })
  is(s.working, true, 'a busy registry outlives the missed-Stop guess')
  is(s.endedBy, null, 'so nothing is guessed to have ended')
  is(s.from, 'registry', 'and the registry gets the credit')

  // The registry, like the hook, may only ever ADD working.
  let violations = 0
  for (const hook of [true, false, undefined])
    for (const registry of ['busy', 'shell', 'idle', 'waiting', undefined])
      for (const regexWorking of [true, false]) {
        const r = decide({ hook, paneWorking: regexWorking, regexWorking, registry })
        if (regexWorking && !r.working) violations++
        if ((registry === 'busy' || registry === 'shell') && !r.working) violations++
      }
  is(violations, 0, 'across all 30 combinations: a live pane is never idle, and neither is a busy registry')
}

console.log('\n16. the session id the rail copies — the registry\'s, under the same trust rules')
{
  const entry = { pid: 67939, sessionId: 'fc4f94d4-7629-4b0c-a756-dcadf87f9fde',
                  status: 'idle', tmux: 'oneterm_smvebagvj:@16.%16' }
  const ours = { pid: 67939, tmux: 'oneterm_smvebagvj' }
  is(registrySessionId(entry, ours), 'fc4f94d4-7629-4b0c-a756-dcadf87f9fde', 'our claude names its own session')
  is(registrySessionId({ ...entry, status: 'bogus' }, ours), 'fc4f94d4-7629-4b0c-a756-dcadf87f9fde',
     'the id does not depend on the status word')
  is(registrySessionId({ ...entry, tmux: 'oneterm_other:@1.%1' }, ours), undefined,
     'ANOTHER tab\'s file never hands this tab its id')
  is(registrySessionId({ ...entry, pid: 1 }, ours), undefined, 'a pid that does not match is ignored')
  is(registrySessionId({ ...entry, tmux: undefined }, ours), undefined, 'no pane recorded → no id')
  is(registrySessionId({ ...entry, sessionId: 'abc; rm -rf ~' }, ours), undefined,
     'anything but the minted shape is no id — it gets pasted into a command line')
  is(registrySessionId({ ...entry, sessionId: 42 }, ours), undefined, 'a non-string is no id')
  is(registrySessionId(undefined, ours), undefined, 'no file (an older Claude Code) → no id')
  is(registrySessionId({ ...entry, pid: undefined }, { pid: undefined, tmux: 'oneterm_smvebagvj' }),
     undefined, 'no live claude pid → no id, even if a file happens to lack one too')
}

console.log('\nrate limits are per account')
{
  const now = 1_000_000_000_000, later = now / 1000 + 3600
  const report = (account, pct, at) => applyEvent(undefined,
    { action: 'status', account, limits: { five_hour: { pct, resets: later } } }, at)
  const entries = [report('', 10, now), report('aclient1', 90, now + 5), report(undefined, 20, now + 1)]
  is(freshestLimits(entries, '', now).five_hour.pct, 20,
     'the main login reads its own newest, not a newer one from another account')
  is(freshestLimits(entries, 'aclient1', now).five_hour.pct, 90, 'the extra account reads its own')
  is(freshestLimits(entries, 'aother99', now), undefined, 'an account with no report shows nothing')
  is(freshestLimits(entries, '', now + 4000_000), undefined, 'a window past its reset is dropped')
  is(freshestLimits([{ limits: { five_hour: { pct: 7, resets: later } }, limitsAt: now }], '', now).five_hour.pct, 7,
     'state saved before accounts existed counts as the main login')
}

console.log(`\n─────────────────────────────\n  ${pass} passed, ${fail} failed`)
console.log(fail ? '  state machine is WRONG — do not ship\n' : '  state machine holds.\n')
process.exit(fail ? 1 : 0)
