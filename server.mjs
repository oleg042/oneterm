/**
 * oneterm — your terminal, in the browser, in one window.
 *
 *   Browser (xterm.js) <--WebSocket--> this host <--PTY--> tmux <-- claude / zsh
 *
 * THE STABILITY DECISION: this host owns nothing.
 *
 * Every session is a tmux session. The host only attaches a PTY to tmux and
 * pumps bytes. So the host can crash, be OOM-killed, be restarted by launchd,
 * or be replaced by a new version mid-session — and your work is untouched,
 * because tmux is still holding it. Reattach and tmux repaints.
 *
 * That also makes tmux the single source of truth for "what sessions exist".
 * There is no in-memory session table to drift, and no localStorage list that
 * can disagree with reality. `tmux ls` IS the list.
 */
import { createServer } from 'node:http'
import { readFile, writeFile, mkdir, access, realpath, stat, rename, readdir, open } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, basename } from 'node:path'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { WebSocketServer } from 'ws'
import pty from 'node-pty'
// Detection lives in its own module so test/detect.test.mjs runs the patterns
// that actually ship, against panes captured from live sessions.
import { classify, liveTail, LIVE_LINES, paneWindow, processTable, claudePid } from './detect.mjs'
// Same reason as detect.mjs: the tests must run the decision that ships, not a
// copy of it. This one has been wrong twice, so it is the last place to allow
// a second implementation to drift.
import { hookWorking as agentsWorking, applyEvent, decideWorking, pruneAgents, registryStatus, registrySessionId,
         tailDiffArms, freshestLimits } from './agentstate.mjs'
// What a branch is called, which conversation it forks and where it lands —
// pure, so test/branch.test.mjs runs the decisions that ship.
import { branchLabel, conversationIdFromTranscript, orderAfter, CONV_ID } from './branch.mjs'
// Which tabs are a group and where a drop lands. The page imports this same
// file from /groups.mjs, so the host and the drag share one set of rules.
import { validGroup, branchGroup } from './groups.mjs'
// Folders: what a folder shows and where a filed tab lands (the page imports
// this same file from /folders.mjs), and the file the folder list lives in.
import { validFolder, folderOf, fileTabs, dissolveFolder, brokenGroups, addFolder, renameFolder, deleteFolder, moveFolder, cleanName } from './folders.mjs'
import { createFolderStore } from './folderstore.mjs'
// Now: the tabs you are working on right now, a list of its own across folders (now.mjs, nowstore.mjs).
import { addNow, dropNow, orderNow, validTab } from './now.mjs'
import { createNowStore } from './nowstore.mjs'
// The tab snapshot: the last known rail on disk, so a reboot/crash can be
// restored with one click (tabsnap.mjs + snapstore.mjs).
import { updateSnapshot, missingSnapshotTabs, serializeSnapshot } from './tabsnap.mjs'
import { createSnapStore } from './snapstore.mjs'
// The Messages panel: the user's prompts from a Claude transcript, and the
// matching used to stop Claude Code's scrollback on a clicked one.
import { userMessageOf, normalizeForMatch, paneHasAnchor, promptLines, newestAsk, newPromptList, addPrompt, findPrompt } from './messages.mjs'
import { writtenBy, newLinkList, addLinks, newestLinks } from './links.mjs'
// The awake switch: reading pmset, and the exact commands its sudoers rule allows.
import { parseSleepDisabled, pmsetArgs, PMSET, sudoersRule, rootInstallCommand, osascriptArgs } from './sleep.mjs'
import { userInfo } from 'node:os'
// Extra Claude subscriptions: names in a file, tokens in the Keychain.
import { accountsFile, readAccounts, validAccount } from './accounts.mjs'

const execFileP = promisify(execFile)
const ROOT = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT ?? 7331)
const PREFIX = 'oneterm_'

/* A DeepSeek tab is a CLAUDE tab (same state detection, chimes, branching) that
 * launches through this script instead of bare `claude`. The script reads the
 * API key from the Keychain and points Claude Code at DeepSeek; it is also what
 * the `deepseek` shell function calls, so the settings live in one place. */
const DEEPSEEK_BIN = join(process.env.HOME || '', '.claude/bin/deepseek')
/* A tab on an extra account is a CLAUDE tab too, launched through a script
 * that hands claude that account's token. No account is the main login. */
const ACCOUNTS_FILE = accountsFile()
const ACCOUNT_BIN = join(ROOT, 'bin', 'claude-account.sh')
const ADD_ACCOUNT_BIN = join(ROOT, 'bin', 'add-account.mjs')
const knownAccount = id => readAccounts(ACCOUNTS_FILE).some(a => a.id === id)
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`

/* launchd gives us a bare PATH, so never rely on it — resolve real paths once. */
const TMUX = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']
  .find(p => existsSync(p)) ?? 'tmux'
const SHELL = process.env.SHELL || '/bin/zsh'
/* One locale, used for the session, the attach client and the tmux server, so
 * they cannot disagree. launchd supplies no LANG, so the fallback is real. */
const LOCALE = process.env.LC_ALL || process.env.LANG || 'en_US.UTF-8'

/** Run a command through a LOGIN shell so the user's real PATH applies. */
const loginShell = (cmd) => [SHELL, '-l', '-c', cmd]

async function tmux(args) {
  try { return (await execFileP(TMUX, args)).stdout } catch (e) { return e.stdout ?? '' }
}

/* ── session registry: tmux is the database ───────────────────────────────── */

/** Metadata rides along as tmux user-options (@oneterm_*), so it survives us. */
async function listSessions() {
  // NOT tab-separated: tmux's format parser eats literal tabs, which silently
  // collapsed every field into the session id and made every attach fail with
  // "session is gone". Any non-whitespace delimiter works; this one won't
  // appear in a label or a path.
  const D = '|~|'
  const fmt = ['#{session_name}', '#{session_created}', '#{session_attached}',
               '#{@oneterm_label}', '#{@oneterm_cwd}', '#{@oneterm_cmd}',
               '#{@oneterm_skip}', '#{@oneterm_order}', '#{@oneterm_group}',
               '#{pane_current_path}', '#{pane_pid}', '#{alternate_on}',
               '#{@oneterm_provider}', '#{@oneterm_folder}', '#{@oneterm_account}'].join(D)
  const out = await tmux(['list-sessions', '-F', fmt])
  const FIELDS = 15
  return out.split('\n').filter(l => l.startsWith(PREFIX)).map(line => {
    const parts = line.split(D)
    // A row with the wrong field count means something injected the delimiter.
    // Drop it rather than render shifted fields as if they were real.
    if (parts.length !== FIELDS) { console.warn('[skip malformed row]', parts[0]); return null }
    const [name, created, attached, label, cwd, cmd, skip, order, group, livePath,
           panePid, alt, provider, folder, account] = parts
    return { id: name.slice(PREFIX.length), name,
             created: Number(created) * 1000, attached: attached !== '0',
             label: label || name, cmd: cmd || 'shell',
             skip: skip === '1',
             // Which API a claude tab runs on. Only 'deepseek' is a value; anything
             // else (including unset) is the Claude subscription, which has no badge.
             provider: provider === 'deepseek' ? 'deepseek' : null,
             // Which subscription a claude tab spends. null is the main login.
             account: validAccount(account) ? account : null,
             order: order === '' || order === undefined ? null : Number(order),
             // Exactly the minted shape or nothing: a hand-set or garbage
             // value is no group, never something the page has to guess at.
             group: validGroup(group) ? group : null,
             // Same rule for the folder: the minted shape or nothing. Whether the
             // folder STILL EXISTS is the page's and the routes' question
             // (folderOf): a tab pointing at a deleted folder is simply in Main.
             folder: validFolder(folder) ? folder : null,
             // THE path. A login shell can cd away from tmux's -c, so the
             // requested cwd is a wish and pane_current_path is the fact.
             // Showing the wish is how `rm -rf build/` hits the wrong tree.
             cwd: livePath || cwd || '',
             // For the kind check and the shell rule in annotateWaiting.
             panePid: Number(panePid) || 0, alt: alt === '1' }
  }).filter(Boolean).sort((a, b) => {
    // explicit drag order first; anything never dragged falls back to age
    const ao = a.order, bo = b.order
    if (ao !== null && bo !== null) return ao - bo
    if (ao !== null) return -1
    if (bo !== null) return 1
    return a.created - b.created
  })
}


/* A multi-session cockpit has to distinguish "working" from "blocked on YOU".
 * tmux can hand us the tail of each pane cheaply, so detect the shapes Claude
 * Code actually uses when it is waiting on a human decision. Without this a
 * blocked agent and an idle shell look identical, which defeats the point of
 * running four at once. */
async function paneTail(name) {
  /* The VISIBLE pane only — no -S, so no scrollback. Both signals we look for
   * describe the current frame: a run marker that is on screen now, or a prompt
   * awaiting an answer now. Reading history meant a marker from an old, long
   * finished turn kept a session pinned to "working". */
  const out = await tmux(['capture-pane', '-p', '-t', name])
  /* Keep LINES, not bytes.
   *
   * This used to be .slice(-2000), which is about 25 lines at 80 columns but
   * only ten at 191 — so on a wide pane the window silently shrank below
   * LIVE_LINES and the detector never saw the bottom of the screen it was
   * supposed to be reading. A session ran visibly for six minutes showing an
   * idle dot because its spinner sat 2,506 characters from the end.
   *
   * It defeated the hook too, which is why it took so long to spot: the hook
   * correctly reported working=true, the truncated pane disagreed for longer
   * than MISSED_STOP_MS, and the missed-Stop fallback concluded the hook was
   * the stale one. One cap, both layers.
   *
   * The byte ceiling stays as a bound on pathological widths, but it is now
   * far enough above any real terminal that it cannot trim a line count. */
  return paneWindow(out)
}
/* A run is detected by sampling an ANIMATING pane, so a single miss is a
 * blink, not an ending. Keep "working" latched for a few seconds after the last
 * positive match: the state stops flickering, the rail dot stops stuttering,
 * and — the point — the transition to "not working" happens exactly once, when
 * the agent has really stopped. */
/* Latches, per session KIND — they were not equal before and that asymmetry
 * was half the false chimes.
 *   claude: watches for positive run markers, and those genuinely vanish for a
 *           while when a turn hands off to sub-agents. At 5s that read as an
 *           ending and chimed mid-run, repeatedly, on a run that never stopped.
 *   shell:  had NO latch at all — one poll where the pane happened to be
 *           byte-identical dropped it straight to "not working". */
const LATCH_CLAUDE = 12000
const LATCH_SHELL  = 6000
const workingUntil = new Map()
const lastTail = new Map()
const lastAlt = new Map()
/* Attaching or resizing a pane makes tmux REFLOW its contents, which changes
 * the captured text without a single byte of new output. The tail-diff can't
 * tell that apart from real work, so a session flashed "working" the moment you
 * clicked it. Suppress the signal briefly and re-baseline instead. */
const settleUntil = new Map()
function settle(name, ms = 1800) {
  settleUntil.set(name, Date.now() + ms)
  lastTail.delete(name)          // next capture becomes the new baseline
  workingUntil.delete(name)      // and drop a latch a reflow would have set
}

/**
 * The PANE half of the answer: is this session working according to its screen,
 * with the latch applied. Arms the latch as a side effect; returns the verdict.
 *
 * The latch is what makes a sampled signal usable — a single missed frame of an
 * animating pane is a blink, not an ending, and every blink used to read as
 * "the run finished" and ring the bell.
 */
function panePulse(s, tail, c) {
  const now = Date.now()
  const latchMs = s.cmd === 'claude' ? LATCH_CLAUDE : LATCH_SHELL
  if (s.cmd === 'claude') {
    if (c.working) workingUntil.set(s.name, now + latchMs)
  } else {
    /* Shells print no run marker, so fall back to "the pane changed since last
     * poll". tmux's #{session_activity} was tried first and rejected: it does
     * not reliably tick for a DETACHED session, so a busy agent read as idle.
     * Comparing the tail works either way. */
    const settling = now < (settleUntil.get(s.name) ?? 0)
    const prev = lastTail.get(s.name), prevAlt = lastAlt.get(s.name)
    lastTail.set(s.name, tail)
    lastAlt.set(s.name, s.alt)
    if (tailDiffArms({ prev, tail, settling, alt: s.alt, prevAlt }))
      workingUntil.set(s.name, now + latchMs)
  }
  return { latchMs, working: now < (workingUntil.get(s.name) ?? 0) }
}

/* ── agent state, reported by Claude Code itself ──────────────────────────
 * Everything below this used to be inferred by matching regexes against the
 * pane. That is now the FALLBACK. Claude Code publishes lifecycle events, and
 * hooks/oneterm-agent-state.sh reports them here, so a turn boundary is a fact
 * rather than a guess about a spinner.
 *
 * PERSISTED, and that is not incidental: this host is designed to be
 * disposable, and it restarts constantly. In-memory state would be lost on
 * every restart and every session would silently drop back to regex — the
 * exact failure this replaces, just rarer and therefore harder to notice. */
// process.env.HOME, not the HOME const — that is declared further down the
// file and this line runs at module load, so referencing it would be a
// temporal dead zone ReferenceError at boot. node --check does not catch it.
const HOOK_FILE = process.env.ONETERM_AGENT_STATE_FILE || join(process.env.HOME, '.oneterm', 'agent-state.json')
/* Keyed by OUR session id, but each entry holds a map of CLAUDE session ids,
 * because ONETERM_SESSION is stamped on the tmux session and is therefore
 * inherited by every pane, window and subprocess inside it. Two `claude`
 * processes in one tmux session — a second window, or a nested invocation from
 * a script — would otherwise share one boolean, and whichever finished last
 * would declare the other one idle while it was still running. Working means
 * ANY agent in the session is working. */
const hookState = new Map()      // our id -> { agents: {claudeSession: {working, at}}, at, transcript }
const hookWorking = id => agentsWorking(hookState.get(id), Date.now())

/* Claude Code's own registry entry for a live claude — what it says and why
   it is trusted is with registryStatus in agentstate.mjs. One small file per
   claude tab per poll; any failure is "no opinion", never an error. */
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')
async function readRegistry(pid) {
  try { return JSON.parse(await readFile(join(CLAUDE_DIR, 'sessions', `${pid}.json`), 'utf8')) }
  catch { return undefined }
}
const hookQuiet = new Map()      // name -> first time the pane contradicted the hook

async function loadHookState() {
  try {
    const raw = JSON.parse(await readFile(HOOK_FILE, 'utf8'))
    let cleaned = false
    for (const [id, v] of Object.entries(raw)) {
      // Migrate the first shape, which held one boolean per session before
      // concurrent agents in a single tmux session were accounted for.
      if (v && !v.agents) { cleaned = true; hookState.set(id, { at: v.at, transcript: v.transcript,
                                              agents: { _: { working: v.working, at: v.at } } }) }
      else {
        /* Retire the anonymous bucket at LOAD as well as on the next event.
           It only exists for migrated state or a machine without python3, and
           alongside a real Claude id it can only be stale — a stale bucket
           stuck on working=true pins the whole session busy, because working
           is ANY agent. Waiting for the next event to clean it up leaves that
           lie in place for however long the session stays quiet. */
        if (v?.agents?._ && Object.keys(v.agents).length > 1) { delete v.agents._; cleaned = true }
        const n = Object.keys(v?.agents ?? {}).length
        if (Object.keys(pruneAgents(v).agents ?? {}).length !== n) cleaned = true
        hookState.set(id, v)
      }
    }
    // Migration and retirement above only touched MEMORY. Write once so the
    // file matches, or every boot repeats the same cleanup on the same rows.
    if (cleaned) saveHookState()
    console.log(`[hook] restored ${hookState.size} session(s)${cleaned ? ', cleaned legacy buckets' : ''}`)
  } catch { /* first run, or unreadable — regex fallback covers it */ }
}
let saveTimer = null
function saveHookState() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(async () => {
    try {
      await mkdir(dirname(HOOK_FILE), { recursive: true })
      /* Temp file + rename, the same as the settings installer. A plain write
         truncated by a crash leaves invalid JSON, and loadHookState would then
         discard EVERY session's state on the next boot — defeating the
         persistence at precisely the moment it exists to survive. This host is
         built to be killed, so that is not a hypothetical. */
      const tmp = HOOK_FILE + '.tmp'
      await writeFile(tmp, JSON.stringify(Object.fromEntries(hookState)))
      await rename(tmp, HOOK_FILE)
    } catch {}
  }, 250)
}
/* start -> a turn began · stop -> it ended · session -> just the id linkage.
 * SubagentStop never reaches here: the hook drops anything carrying agent_id. */
function applyAgentEvent({ id, action, detail, claudeSession, transcript, model, ctxPct, ctxSize, limits, account }) {
  if (!id) return false
  const before = hookState.get(id)?.transcript
  const entry = applyEvent(hookState.get(id),
                           { action, claudeSession, transcript, model, ctxPct, ctxSize, limits, account })
  hookState.set(id, entry)

  /* A branch's lineage (@oneterm_fork_of/_at) describes the conversation the
     tab was BORN with. When the tab moves to another one — /clear, or a new
     claude started in it — that record says nothing about what it now holds,
     and /branch falling back to it would fork a conversation the tab left.
     A tab's first SessionStart has no `before`, so a fresh branch keeps it. */
  if (before && entry.transcript && entry.transcript !== before) {
    for (const k of ['@oneterm_fork_of', '@oneterm_fork_at'])
      tmux(['set-option', '-u', '-t', PREFIX + id, k])      // best effort; tmux() never throws
  }

  /* A status report is not a turn boundary and must not be treated as one.
     Clearing hookQuiet here would be a real bug rather than a cosmetic one:
     that timestamp is how decideWorking eventually gives up on a Stop that
     was lost while the host was restarting, and the status line re-renders
     often enough to reset it forever — pinning the session working for good.
     It is also far too frequent to log. */
  if (action === 'status') { saveHookState(); return true }

  /* A stop — or the agent exiting — CLEARS the latch. That is what the event buys us: the pane's own
     verdict becomes authoritative immediately instead of 12 seconds later.
     If a turn is genuinely still running the next poll re-arms it. */
  if ((action === 'stop' || action === 'end') && hookWorking(id) !== true) workingUntil.delete(PREFIX + id)
  hookQuiet.delete(PREFIX + id)
  saveHookState()
  const w = hookWorking(id)
  console.log(`[hook] ${id} ${action}${detail ? `(${detail})` : ''}`
    + (w === undefined ? '' : ` working=${w ? 1 : 0}`)
    + (Object.keys(entry.agents).length > 1 ? ` (${Object.keys(entry.agents).length} agents)` : ''))
  return true
}

/* There were NO logs, so a false chime could only be argued about, never
 * diagnosed. The sound fires client-side off these two booleans, so record
 * every flip together with the evidence that caused it: which pattern matched,
 * and what the bottom of the pane actually said. Transitions only — logging
 * every poll would bury the one line that matters. */

/* The state log quotes the bottom of the pane, and the log is world-readable
 * and never rotated, so anything secret-shaped is cut out first. Signing in an
 * extra account prints its token into a shell tab, and a shell tab's state is
 * read off exactly that text. BEFORE the 180-character cut: after it, the
 * sk-ant prefix is gone and only the body is left to match. */
const redactSecrets = t => String(t)
  .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-[redacted]')
  .replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]')

const prevState = new Map()
function logState(s, why, tail) {
  const p = prevState.get(s.name)
  prevState.set(s.name, { working: s.working, waiting: s.waiting })
  if (!p) return                                   // first sight is not a flip
  if (p.working === s.working && p.waiting === s.waiting) return
  console.log(`[state] ${s.name} ${s.cmd}`
    + ` work ${p.working ? 1 : 0}->${s.working ? 1 : 0}`
    + ` wait ${p.waiting ? 1 : 0}->${s.waiting ? 1 : 0}`
    + ` via ${why} | ${JSON.stringify(redactSecrets(liveTail(tail, 3)).slice(-180))}`)
}
let sessionCache = { at: 0, data: null }, sessionGen = 0
async function sessionsCached() {
  // /sessions costs one spawn per session (capture-pane). A short cache keeps a
  // second tab, or a double render, from multiplying that.
  if (Date.now() - sessionCache.at < 700 && sessionCache.data) return sessionCache.data
  /* Never read a layout half-written: /reorder and /branch write order and
     groups one tmux call at a time, and a read between them saw a tab moved
     but not yet regrouped — a group with a hole in it. */
  await layoutBusy
  /* A read takes a while (a capture-pane per session), and a layout write can
     start in the middle of it. That read may hold the layout from BEFORE the
     write: serve it to whoever asked, but never cache it — cached, it was
     handed out for the next 700ms, and a page that took it and then dropped a
     second tab sent the old groups back and undid the first drop. */
  const gen = sessionGen
  const data = await annotateWaiting(await listSessions())
  if (gen === sessionGen) sessionCache = { at: Date.now(), data }
  return data
}
/* The folder list: a file, held in memory by the host and written through. It
   is read once at start (see the listen call) and changes only inside a
   layoutWrite, so a read behind `await layoutBusy` never sees half of one. The
   path can be overridden so a test host never touches the real list. */
const FOLDERS_FILE = process.env.ONETERM_FOLDERS_FILE || join(process.env.HOME, '.oneterm', 'folders.json')
const folderStore = createFolderStore(FOLDERS_FILE)
/* The Now list: a file too, for the same reason. Not a layout change — it moves
   no tab and changes no folder — so it is not in LAYOUT_MUTATIONS, but its
   writes still queue behind layoutWrite so two windows never interleave a
   read-modify-write. */
const NOW_FILE = process.env.ONETERM_NOW_FILE || join(process.env.HOME, '.oneterm', 'now.json')
const nowStore = createNowStore(NOW_FILE)

/* The tab snapshot: the rail as it last stood, kept in ~/.oneterm/tabs.json.
   Unlike tmux options, it outlives a reboot. Entries whose tmux session died
   without a /kill stay as missing and the Restore button recreates them —
   same cwd, label, folder, group, order, permissions and conversation. */
const SNAPSHOT_FILE = process.env.ONETERM_SNAPSHOT_FILE || join(process.env.HOME, '.oneterm', 'tabs.json')
const snapStore = createSnapStore(SNAPSHOT_FILE)
const pendingKills = new Set()        // ids closed through /kill since the last flush
const pendingConv = new Map()         // restored tab id -> conv id until its hook reports
let snapTimer = null, snapRunning = Promise.resolve()

function scheduleSnapshot(delay = 900){
  // Coalesce, never push back: /agent-event status reports arrive every few
  // seconds per busy tab, and a reset timer would starve the snapshot for as
  // long as any tab is busy.
  if (snapTimer) return
  snapTimer = setTimeout(() => {
    snapTimer = null
    snapRunning = snapRunning
      .then(() => layoutWrite(flushSnapshot))
      .catch(e => console.warn('[snapshot]', e?.message ?? e))
  }, delay)
}

function snapshotLive(list){
  return list.map(s => {
    let convId
    if (s.cmd === 'claude'){
      const hookConv = conversationIdFromTranscript(hookState.get(s.id)?.transcript)
      if (hookConv) pendingConv.delete(s.id)
      convId = hookConv || pendingConv.get(s.id) || undefined
    }
    return { ...s, convId }
  })
}

async function flushSnapshot(){
  const killed = new Set(pendingKills); pendingKills.clear()
  const list = (await listSessions()).filter(s => !killed.has(s.id))
  const liveIds = new Set(list.map(s => s.id))
  for (const id of [...pendingConv.keys()]) if (!liveIds.has(id)) pendingConv.delete(id)
  const next = updateSnapshot(snapStore.get(), snapshotLive(list), nowStore.get(), { killed })
  if (serializeSnapshot(next) !== snapStore.text()) await snapStore.save(next)
}

const restorableCount = live => missingSnapshotTabs(snapStore.get(), live).length

/* ── Claude transcript: the Messages drawer (prompts + links) + scroll-to ──
   The JSONL grows for days and some transcripts are hundreds of MB, so what
   the drawer shows is cached per file and only newly appended bytes are read
   on the next ask. Only complete newline-terminated lines are looked at. */
const transcriptCache = new Map()   // path -> freshTranscript()
const freshTranscript = () => ({ offset: 0, pending: Buffer.alloc(0), ...newPromptList(), ...newLinkList() })
const transcriptLocks = new Map()   // path -> in-flight promise (one reader per file)

async function readTranscriptMessages(path){
  let cache = transcriptCache.get(path)
  if (!cache){
    cache = freshTranscript()
    transcriptCache.set(path, cache)
  }
  let st
  try { st = await stat(path) } catch { return cache }
  if (st.size < cache.offset) Object.assign(cache, freshTranscript())
  if (st.size === cache.offset) return cache
  const fh = await open(path, 'r')
  try {
    let pos = cache.offset, pending = cache.pending
    const end = st.size, CHUNK = 1 << 20
    while (pos < end){
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, end - pos))
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos)
      if (!bytesRead) break
      pos += bytesRead
      const data = pending.length ? Buffer.concat([pending, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
      let start = 0, nl
      while ((nl = data.indexOf(10, start)) >= 0){
        const line = data.subarray(start, nl)
        start = nl + 1
        // Most lines are tool calls and tool output, often huge, so they are
        // ruled out on their bytes, before decoding or parsing. A prompt is a
        // user record without a tool result, or a queued_command attachment
        // (typed while Claude was working); a reply matters only for its links.
        const isPrompt = line.includes('"type":"user"') ? !line.includes('"tool_result"')
          : line.includes('"queued_command"') && line.includes('"humanTurn":true')
        const hasLink = line.includes('://') && (isPrompt ||
          (line.includes('"type":"assistant"') && line.includes('"type":"text"')))
        if ((!isPrompt && !hasLink) || line.includes('"isSidechain":true')) continue
        let obj
        try { obj = JSON.parse(line.toString('utf8')) } catch { continue }
        const m = isPrompt ? userMessageOf(obj) : null
        if (m) addPrompt(cache, m)
        // Links are the extra here: whatever a text does to them, prompts still list.
        try {
          const wrote = hasLink ? writtenBy(obj) : null
          if (wrote) addLinks(cache, wrote)
        } catch {}
      }
      pending = Buffer.from(data.subarray(start))
    }
    cache.pending = pending
    cache.offset = pos
  } finally { await fh.close() }
  return cache
}

/* Serialize readers of the same transcript: two concurrent first opens would
   otherwise both read from offset 0 and append every prompt twice. */
async function transcriptMessages(path){
  const prev = transcriptLocks.get(path) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(() => readTranscriptMessages(path))
  transcriptLocks.set(path, run)
  try { return await run }
  finally { if (transcriptLocks.get(path) === run) transcriptLocks.delete(path) }
}

/* The newest thing you asked in a tab, for its second line in the rail. Read
   from the END: every tab needs this on every poll, and parsing a 100 MB
   transcript from the top to show its last line would stall the whole host.
   Windows step back from the end until one holds an ask; after that only the
   bytes appended since are looked at. Never throws — a tab without an answer
   shows its path, as it did before. */
const askCache = new Map()           // path -> { offset, ask }
const ASK_WINDOW = 1 << 20, ASK_BACK = 64 << 20
async function lastAsk(path){
  if (!path) return undefined
  let c = askCache.get(path)
  try {
    const { size } = await stat(path)
    if (!c || size < c.offset) c = { offset: 0, ask: undefined }     // first look, or rewritten
    if (size === c.offset) return c.ask
    const floor = Math.max(c.offset, size - ASK_BACK)
    const fh = await open(path, 'r')
    try {
      let hi = size, span = ASK_WINDOW, offset = null, ask = null
      while (hi > floor && !ask){
        const lo = Math.max(floor, hi - span)
        const buf = Buffer.allocUnsafe(hi - lo)
        const { bytesRead } = await fh.read(buf, 0, buf.length, lo)
        if (bytesRead < buf.length) break                            // it shrank under us: next poll
        /* Whole lines only. The last one may still be being written, and the
           first is cut by the window — it is read with the window before. */
        const last = offset === null ? buf.lastIndexOf(10) : buf.length - 1
        const first = lo > floor ? buf.indexOf(10) : -1
        if (last < 0 || (lo > floor && first === last)){             // one line longer than the window
          if (lo === floor) break
          span *= 2; continue
        }
        if (offset === null) offset = lo + last + 1
        ask = newestAsk(buf.subarray(first + 1, last))
        hi = lo + first + 1
        span = ASK_WINDOW
      }
      if (offset !== null) c = { offset, ask: ask ?? c.ask }
    } finally { await fh.close() }
    askCache.set(path, c)
  } catch {}
  return c?.ask
}

/* The transcript can be found even when the hook state has not reported it
   yet (or agent-state.json was lost): fall back to Claude Code's own project
   folder named after the conversation id. */
async function transcriptPathFor(id, convId){
  const hs = hookState.get(id)?.transcript
  if (hs) return hs
  if (!convId) return null
  const root = join(HOME, '.claude', 'projects')
  try {
    for (const d of await readdir(root)){
      const p = join(root, d, `${convId}.jsonl`)
      if (await exists(p)) return p
    }
  } catch {}
  return null
}

async function transcriptForSession(id){
  const hs = hookState.get(id)?.transcript
  if (hs) return hs
  const s = (await sessionsCached()).find(x => x.id === id)
  return transcriptPathFor(id, s?.convId)
}

const sleepMs = ms => new Promise(r => setTimeout(r, ms))

/* Claude Code's TUI handles the wheel itself (mouseTrackingMode "any"): an
   SGR wheel report sent into the pane scrolls its own transcript view. We
   send one wheel notch at a time and capture the pane, stopping the moment
   the clicked message is on screen — no terminal-level guessing. */
async function sendWheel(name, up, cols, rows, count = 1){
  const x = Math.max(1, Math.floor(cols / 2)), y = Math.max(1, Math.floor(rows / 2))
  const report = `\x1b[<${up ? 64 : 65};${x};${y}M`.repeat(count)
  const hex = Buffer.from(report, 'latin1').toString('hex').match(/../g)
  await tmux(['send-keys', '-t', name, '-H', ...hex])
}

/* Rows of the captured pane that are Claude Code's user-prompt lines (❯ …)
   carrying this message's anchor. */
function promptRows(pane, anchor, exact){
  return promptLines(pane)
    .filter(({ line }) => {
      const norm = normalizeForMatch(line)
      return exact ? norm === anchor : norm.startsWith(anchor)
    })
    .map(x => x.row)
}

/* How many lines the view moved between two captures (we send 4 wheel
   reports per step, but read the real shift so a dropped report never
   corrupts occurrence counting). */
function scrollShift(a, b){
  for (let s = 1; s <= 12; s++){
    let score = 0
    for (let i = 0; i + s < b.length && i < a.length; i++)
      if (a[i].trim().length > 3 && a[i] === b[i + s]) score++
    if (score >= 4) return s
  }
  return 4
}

async function scrollToAnchor(name, anchor, exact = false, targetRank = 1, unique = true){
  if (!anchor) return { ok: false, error: 'message_not_visible', up: 0, down: 0 }
  const size = (await tmux(['display-message', '-p', '-t', name, '#{pane_width} #{pane_height}']))
    .trim().split(/\s+/).map(Number)
  const cols = size[0] > 0 ? size[0] : 80, rows = size[1] > 0 ? size[1] : 24
  const capture = () => tmux(['capture-pane', '-p', '-t', name])
  let up = 0, down = 0
  const myGen = scrollCancelGen
  const cancelled = () => scrollCancelGen !== myGen
  let pane = await capture()
  /* A unique anchor already on screen (we might be scrolled up) is the one
     message; a repeated one — two "push" prompts — needs the full count
     below so it cannot stop on the wrong occurrence. */
  if (unique && paneHasAnchor(pane, anchor, exact)) return { ok: true, found: true, already: true }
  /* If the view is already scrolled up, come back to the bottom first — the
     "Jump to bottom" bar is Claude Code's own indicator of that state. Never
     start rank counting from a mid-scroll view. */
  let sameDown = 0, lastDown = pane
  while (pane.includes('Jump to bottom')){
    if (cancelled()) return { ok: false, error: 'cancelled', up, down }
    if (down >= 20000) return { ok: false, error: 'not_at_bottom', up, down }
    await sendWheel(name, false, cols, rows, 8)
    down += 8
    await sleepMs(25)
    const nextPane = await capture()
    if (nextPane === lastDown){ if (++sameDown >= 3) break }
    else { sameDown = 0; lastDown = nextPane }
    pane = nextPane
  }
  if (pane.includes('Jump to bottom')) return { ok: false, error: 'not_at_bottom', up, down }
  /* Scroll up from the bottom, assigning each matching prompt line its rank
     from the newest: at the bottom the lowest match is rank 1, and every new
     match entering from the top is the next older occurrence. Stop when the
     clicked occurrence's rank is on screen. */
  let prev = pane.split('\n')
  let active = new Map()          // rank -> row in the current pane
  let nextRank = 1
  for (const y of promptRows(pane, anchor, exact).sort((a, b) => b - a)) active.set(nextRank++, y)
  const targetVisible = () => {
    for (const [rank, y] of active) if (rank === targetRank && y >= 0) return true
    return false
  }
  if (targetVisible()) return { ok: true, found: true, down }
  /* One wheel report is one scrolled line in Claude Code; batch 8 per capture
     so a long transcript takes seconds, not a minute — the pane is ~30 lines
     tall, so a message cannot slip between 8-line steps. Bound by both lines
     and wall time, and honor a cancel from the drawer closing. */
  let same = 0
  const started = Date.now()
  while (up < 6000 && Date.now() - started < 15000){
    if (cancelled()) return { ok: false, error: 'cancelled', up, down }
    await sendWheel(name, true, cols, rows, 8)
    up += 8
    await sleepMs(22)
    pane = await capture()
    const lines = pane.split('\n')
    if (lines.join('\n') === prev.join('\n')){
      if (++same >= 3) break
      continue
    }
    same = 0
    const shift = scrollShift(prev, lines)
    const cur = new Set(promptRows(pane, anchor, exact))
    const predicted = new Map()
    for (const [rank, y] of active){
      const ny = y + shift
      if (cur.has(ny)) predicted.set(rank, ny)
    }
    const usedRows = new Set(predicted.values())
    const fresh = [...cur].filter(y => !usedRows.has(y)).sort((a, b) => b - a)
    for (const y of fresh) predicted.set(nextRank++, y)
    active = predicted
    prev = lines
    if (targetVisible()) return { ok: true, found: true, up, down }
  }
  return { ok: false, error: 'message_not_visible', up, down }
}
let scrollChain = Promise.resolve()
let scrollCancelGen = 0

/* A layout change, at its start AND its end: a read that began before or
   during it is not cacheable. Only for what changes the layout — the status
   line's /agent-event fires every few seconds per busy tab, and counting it
   would leave hardly any read cacheable at all. */
const LAYOUT_MUTATIONS = new Set(['/new', '/kill', '/rename', '/reorder', '/branch', '/accounts/add',
                                  '/file', '/folder/new', '/folder/rename', '/folder/delete', '/folder/reorder',
                                  '/restore', '/reopen'])
function layoutChanged() { sessionGen++; sessionCache = { at: 0, data: null } }
/* Layout writes run one at a time, and reads wait for the one in flight. */
let layoutBusy = Promise.resolve()
function layoutWrite(fn) {
  const run = layoutBusy.then(fn, fn)
  layoutBusy = run.catch(() => {})
  return run
}

/* A tab's kind follows what is RUNNING in it, read from the process table
 * (see runsClaude in detect.mjs for why not the launch tag or tmux's
 * pane_current_command). Promotion is immediate: a claude in the tree is a
 * fact. Demotion waits for two polls in a row and a tab older than the
 * login shell's startup, because a claude tab is briefly claude-less while
 * `zsh -l` reads its rc files — and demoting it there would flash SH and
 * switch it to the shell rule for its first seconds. The wrapper still
 * demotes on exit as before; this catches the claude typed by hand. */
const KIND_GRACE_MS = 15000
const kindMiss = new Map()       // name -> consecutive polls a claude tab showed no claude
async function reconcileKinds(list) {
  let table
  try {
    table = processTable((await execFileP('ps', ['-axo', 'pid=,ppid=,args='],
                                          { maxBuffer: 16 * 1024 * 1024 })).stdout)
  } catch { return }
  // An empty table is a failed read, not a machine with no claude on it —
  // acting on it would demote every tab at once.
  if (table.args.size === 0) return
  const now = Date.now()
  for (const s of list) {
    if (!s.panePid) continue
    const pid = claudePid(s.panePid, table)   // also the key to its registry entry
    const live = pid !== undefined
    s.claudePid = pid
    if (live || s.cmd !== 'claude') kindMiss.delete(s.name)
    else kindMiss.set(s.name, (kindMiss.get(s.name) ?? 0) + 1)
    const next = live ? 'claude'
      : (s.cmd === 'claude' && kindMiss.get(s.name) >= 2 && now - s.created > KIND_GRACE_MS) ? 'shell'
      : s.cmd
    if (next === s.cmd) continue
    console.log(`[kind] ${s.name} ${s.cmd}->${next} (process tree)`)
    s.cmd = next
    kindMiss.delete(s.name)
    tmux(['set-option', '-t', s.name, '@oneterm_cmd', next])   // tmux is the store
    scheduleSnapshot(300)
    // Whatever the old rule latched or baselined belongs to the old rule.
    workingUntil.delete(s.name); lastTail.delete(s.name); lastAlt.delete(s.name)
  }
}

async function annotateWaiting(list) {
  await reconcileKinds(list)
  await Promise.all(list.map(async (s) => {
    try {
      const tail = await paneTail(s.name)
      const c    = classify(tail, s.cmd)          // pure, shared with the tests
      const pane = panePulse(s, tail, c)          // pane + latch bookkeeping

      // Claude Code's own status for this tab, when it has written one.
      const who = { pid: s.claudePid, tmux: s.name }
      const entry = s.claudePid === undefined ? undefined : await readRegistry(s.claudePid)
      const registry = registryStatus(entry, who)

      // The rule this implements lives in agentstate.mjs, next to the code.
      const d = decideWorking({
        hook: hookWorking(s.id),
        registry,
        paneWorking: c.working,
        regexWorking: pane.working,
        quietSince: hookQuiet.get(s.name) ?? null,
      })

      s.working   = d.working
      /* Claude Code's own registry says "waiting" ("input needed") exactly while
         a dialog is open on you — the process's answer, not a reading of the
         screen. The pane check stays as the net for an older Claude Code with
         no entry, and for any dialog the registry might not flag. */
      s.waiting   = registry === 'waiting' || c.waiting
      s.latchMs   = d.latched ? pane.latchMs : 0  // an event needs no blink tolerance
      s.stateFrom = d.from                        // the ACTUAL decider
      // What says it is not working — the page only chimes on evidence.
      s.endedBy   = s.working ? null : d.endedBy

      /* Reported by the status line, not inferred here. Undefined until the
         first render arrives — the rail draws nothing rather than a zero,
         because "0%" and "don't know yet" are different things. */
      const hs = hookState.get(s.id)
      s.ctxPct = hs?.ctxPct
      s.model  = hs?.model
      /* The conversation running in the tab, for the rail's copy button.
         Claude Code's registry first — the live process naming itself — and
         the transcript the hook last stamped when there is no entry (an older
         Claude Code). A shell has none, even one that used to run claude. */
      s.convId = s.cmd !== 'claude' ? undefined
        : registrySessionId(entry, who) ?? conversationIdFromTranscript(hs?.transcript) ?? undefined
      s.lastAsk = s.cmd === 'claude' ? await lastAsk(hs?.transcript) : undefined
      /* NOT hs.limits. These windows belong to the tab's ACCOUNT, not the session,
         and a session only reports them when it happens to re-render — so
         per-session values are just snapshots from different moments, and the
         weekly number visibly changed as you switched tabs. Every session gets
         the newest reading anyone on its account has. */
      s.limits = freshestLimits(hookState.values(), s.account ?? '')

      if (d.quietSince === null) hookQuiet.delete(s.name)
      else hookQuiet.set(s.name, d.quietSince)

      // Actively PRINTING is never "needs you" (classify already applied that
      // for the claude path). Background work is not printing, so it does not
      // hide a prompt: a shell can run behind a question that is blocked on you.
      if (s.working && s.cmd !== 'claude') s.waiting = false

      logState(s, d.why ?? (s.cmd === 'claude' ? c.why : 'tail-diff'), tail)
    } catch (e) {
      /* Log this path too. The client still receives working=false here and can
         chime on it, and without a line the one stray sound nobody can explain
         is the one with no evidence. It also keeps prevState honest: skipping
         it left the previous value in place, so the next real transition was
         logged with the wrong "from". */
      s.waiting = false; s.working = false
      s.endedBy = 'unknown'                       // a failed read is not evidence of an ending
      logState(s, 'capture failed: ' + (e?.message ?? e), '')
    }
  }))
  // These are keyed by session name and would otherwise grow forever in a
  // process designed to run for weeks.
  const live = new Set(list.map(s => s.name))
  for (const k of lastTail.keys())     if (!live.has(k)) lastTail.delete(k)
  for (const k of lastAlt.keys())      if (!live.has(k)) lastAlt.delete(k)
  for (const k of kindMiss.keys())     if (!live.has(k)) kindMiss.delete(k)
  for (const k of settleUntil.keys())  if (!live.has(k)) settleUntil.delete(k)
  for (const k of workingUntil.keys()) if (!live.has(k)) workingUntil.delete(k)
  for (const k of prevState.keys())    if (!live.has(k)) prevState.delete(k)
  for (const k of hookQuiet.keys())    if (!live.has(k)) hookQuiet.delete(k)
  // hookState is keyed by our session id, not the tmux name, and it is the one
  // map that outlives the process — so pruning it is what stops the on-disk
  // file growing for the life of the machine.
  const liveIds = new Set(list.map(s => s.id))
  let pruned = false
  for (const k of hookState.keys()) if (!liveIds.has(k)) { hookState.delete(k); pruned = true }
  if (pruned) saveHookState()
  const inUse = new Set([...hookState.values()].map(v => v?.transcript))
  for (const k of askCache.keys()) if (!inUse.has(k)) askCache.delete(k)
  return list
}

/* ── past conversations, across every folder ──────────────────────────────
 * Claude Code keeps one JSONL per conversation under ~/.claude/projects/<dir>.
 * Its own /resume picker is scoped to the folder you launched in, so resuming
 * something from another project means knowing which folder it was and going
 * there first. Everything needed to skip that is already in the file.
 *
 * The cwd is read FROM THE TRANSCRIPT, never decoded from the directory name:
 * that name is the path with slashes turned into dashes, and a folder whose
 * own name contains a dash — skanai-dispatch — is then impossible to decode
 * unambiguously. The file states its cwd; use it. */
const CLAUDE_PROJECTS = join(process.env.HOME, '.claude', 'projects')
const CONV_LIMIT = 80          // a picker, not an archive
const CONV_HEAD  = 64 * 1024   // metadata lives in the first few lines…
const CONV_HEAD_MAX = 4 * 1024 * 1024  // …grown ×4 up to this, see readConversation
/* …but RECENCY lives at the other end, and not in the file's mtime.
 *
 * Sorting by mtime looked right for months and is wrong: Claude Code appends
 * its own housekeeping — bridge-session, system — to many transcripts at once,
 * so fourteen conversations were stamped within the same 2.5 seconds and every
 * one of them read "29m" in the picker, including ones untouched for days.
 * mtime answers "when did Claude Code last write to this file", which is a
 * different question from "when did you last talk in here".
 *
 * Generous, because a single attachment record can be enormous and the tail
 * has to contain at least one complete message line to be any use. */
const CONV_TAIL  = 256 * 1024
let convCache = { at: 0, data: null }

/** Pull {id, cwd, title, at} out of one transcript without reading all of it. */
async function readConversation(path, mtime) {
  let fh
  try {
    fh = await open(path, 'r')
    /* The head GROWS until it holds a complete line with the cwd. A fixed 64KB
       missed 16 of 170 real conversations on one machine: the first line that
       carries a cwd is the first user message, and a pasted prompt made that
       single line 71–165KB — cut off by the read, dropped as a fragment, and
       the conversation could not be placed. It vanished from the resume
       picker, and a branch of it was refused as "nothing to branch". Only a
       file that has not yet produced id+cwd pays for a bigger read. */
    let cwd = null, title = null, id = null, firstUser = null
    for (let size = CONV_HEAD; ; size *= 4) {
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(size), 0, size, 0)
      // The last line of a bounded read is usually truncated — drop it.
      const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n'); lines.pop()
      // Re-scanning from the top on a bigger read is harmless: every field is ??=.
      for (const line of lines) {
        let d; try { d = JSON.parse(line) } catch { continue }
        id    ??= d.sessionId
        cwd   ??= d.cwd
        title ??= d.customTitle
        if (!firstUser && d.type === 'user') {
          const c = d.message?.content
          const t = typeof c === 'string' ? c
                  : Array.isArray(c) ? c.filter(x => x?.type === 'text').map(x => x.text).join(' ')
                  : ''
          if (t.trim()) firstUser = t.trim().replace(/\s+/g, ' ').slice(0, 120)
        }
        if (id && cwd && title && firstUser) break
      }
      if ((id && cwd) || bytesRead < size || size >= CONV_HEAD_MAX) break
    }
    if (!id || !cwd) return null          // cannot resume what we cannot place

    /* When did this conversation last say anything? Read the END of the file
       and take the newest user/assistant record's own timestamp. Only those
       two types count: everything else in here is bookkeeping that Claude Code
       writes on its own schedule, which is exactly what made every row show
       the same age. Falls back to mtime when the tail holds no complete
       message — wrong in the old way, rather than missing. */
    /* …and which folder does it live in NOW? Usually the first cwd. But a
       conversation that moved into a worktree mid-session keeps its first cwd
       in the head, while a `relocated` record, every later line, and the
       project folder the transcript is filed under all say the worktree.
       Resuming or branching it in the first cwd put the agent in the MAIN
       checkout — editing it while the conversation believed it was in a
       worktree. The project folder decides, because it is where Claude Code
       filed this file: the path with every non-alphanumeric turned into '-'.
       Not simply "the newest cwd", which a Bash `cd` can move. */
    const folder = basename(dirname(path))
    const filedUnder = p => typeof p === 'string' && p.replace(/[^A-Za-z0-9]/g, '-') === folder
    const needHome = !filedUnder(cwd)
    let home = null

    const size = (await fh.stat()).size
    const tailStart = Math.max(0, size - CONV_TAIL)
    let at = mtime, dated = false
    if (size > 0) {
      const t = await fh.read(Buffer.alloc(Math.min(CONV_TAIL, size)), 0,
                              Math.min(CONV_TAIL, size), tailStart)
      const tailLines = t.buffer.subarray(0, t.bytesRead).toString('utf8').split('\n')
      if (tailStart > 0) tailLines.shift()     // first line of a mid-file read is a fragment
      for (let i = tailLines.length - 1; i >= 0 && !(dated && (home || !needHome)); i--) {
        let d; try { d = JSON.parse(tailLines[i]) } catch { continue }
        if (needHome && !home && filedUnder(d.relocatedCwd ?? d.cwd)) home = d.relocatedCwd ?? d.cwd
        if (dated || (d.type !== 'user' && d.type !== 'assistant')) continue
        const ts = Date.parse(d.timestamp ?? '')
        if (Number.isFinite(ts)) { at = ts; dated = true }
      }
    }
    // Only while it exists: a removed worktree sends it back to where it began.
    if (home && await isDir(home)) cwd = home
    return { id, cwd, title: title || firstUser || basename(cwd), preview: firstUser || '', at }
  } catch { return null }
  finally { await fh?.close().catch(() => {}) }
}

/** The uuid of the newest message in a transcript — where it ENDS right now.
 *  null for a file that is missing or has no message with a uuid yet. */
async function lastMessageUuid(path) {
  let fh
  try {
    fh = await open(path, 'r')
    const size = (await fh.stat()).size
    const start = Math.max(0, size - CONV_TAIL)
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(Math.min(CONV_TAIL, size)), 0,
                                                Math.min(CONV_TAIL, size), start)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
    if (start > 0) lines.shift()             // first line of a mid-file read is a fragment
    for (let i = lines.length - 1; i >= 0; i--) {
      let d; try { d = JSON.parse(lines[i]) } catch { continue }
      if ((d.type === 'user' || d.type === 'assistant') && typeof d.uuid === 'string') return d.uuid
    }
    return null
  } catch { return null }
  finally { await fh?.close().catch(() => {}) }
}

async function readConversations() {
  if (Date.now() - convCache.at < 15_000 && convCache.data) return convCache.data
  const found = []
  try {
    for (const dir of await readdir(CLAUDE_PROJECTS)) {
      const full = join(CLAUDE_PROJECTS, dir)
      let names; try { names = await readdir(full) } catch { continue }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue
        try { found.push({ path: join(full, n), mtime: (await stat(join(full, n))).mtimeMs }) } catch {}
      }
    }
  } catch { /* no ~/.claude/projects — nothing to resume */ }
  // Newest first, and only open the ones a picker will actually show: reading
  // the head of 119 files on every keystroke is not free.
  found.sort((a, b) => b.mtime - a.mtime)
  const data = (await Promise.all(
    found.slice(0, CONV_LIMIT).map(f => readConversation(f.path, f.mtime))
  )).filter(Boolean)
  /* Re-sort on the REAL timestamp. The slice above is ordered by mtime, which
     is a fine cheap filter for "which files are worth opening" but not for the
     order they are shown in — mtime moves when Claude Code writes housekeeping,
     so the newest file is not reliably the newest conversation. */
  data.sort((a, b) => b.at - a.at)
  convCache = { at: Date.now(), data }
  return data
}

async function createSession({ id, cmd, cwd, cols, rows, skip, resume, fork, label, provider, folder, account, run }) {
  const name = PREFIX + id
/* What a dead TUI leaves behind.
 *
 * claude is a full-screen program: it turns on mouse tracking, focus
 * reporting, bracketed paste and colour-scheme reports, and on a clean exit it
 * turns them all off again. On an UNCLEAN one — SIGKILL from Activity Monitor,
 * an OOM, a crash — it does not, and the modes belong to the terminal, not to
 * the process that set them. The login shell we fall through to knows nothing
 * about any of them, so the pane keeps reporting: every mouse MOVEMENT arrives
 * at zsh as a keystroke and types itself onto the command line
 * (ESC[<35;x;yM per pixel of travel), focus changes type ESC[I and ESC[O, and
 * a theme switch types ESC[?997;1n. Observed: a shell prompt filling itself
 * with "35;42;22M35;42;23M…" faster than it could be read, with the cursor
 * invisible because claude had hidden it.
 *
 * So the fallthrough resets the terminal itself. Not `reset`/`tput reset`,
 * which clears the screen and throws away the scrollback the fallthrough
 * exists to preserve — just the modes a TUI is known to own, plus stty for the
 * line discipline, which a killed program leaves in raw mode. */
const TTY_RESET = "stty sane 2>/dev/null; printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1004l\\033[?1005l\\033[?1006l\\033[?1015l\\033[?1016l\\033[?2004l\\033[?2031l\\033[?1049l\\033[?25h\\033[?7h\\033[r\\033[m'"

  /* A resumed conversation is still a claude session; it just starts with
     --resume <id>. The id comes from the transcript's own sessionId, and the
     session is created with that conversation's cwd, so the agent wakes up
     where it left off rather than wherever the picker was opened from. */
  const agentBin = provider === 'deepseek' ? shq(DEEPSEEK_BIN)
    : account ? `${shq(ACCOUNT_BIN)} ${account}`          // validated: it lands on a command line
    : 'claude'
  const claudeCmd = agentBin
    + (skip ? ' --dangerously-skip-permissions' : '')
    + (resume ? ` --resume ${resume}` : '')
    /* A BRANCH: the same conversation under a new session id, so the two tabs
       diverge from here and neither writes into the other's transcript. */
    + (resume && fork ? ' --fork-session' : '')
  /* A claude session must OUTLIVE claude.
   *
   * This used to be bare `claude`, which made the agent the tmux session's
   * only command — so the moment it exited, tmux had nothing left to run and
   * ended the session. The tab vanished from the rail with no click, no
   * confirmation and no /kill in the log, and the conversation could only be
   * recovered through the resume picker. Claude Code exits on its own for
   * ordinary reasons: "Restart to update" after an auto-update (ten sessions
   * here were spread across six different versions), /quit, ctrl-D, a crash.
   *
   * Falling through to a login shell keeps the tmux session, the id, the
   * label, the scrollback and the tab. The echo is there because an empty
   * shell prompt where an agent used to be is its own small mystery. */
  /* …and when it falls through, the session RE-LABELS ITSELF as a shell.
   *
   * @oneterm_cmd is what the rail reads for the CC/SH tag and what the
   * detector keys its patterns off, so leaving it on "claude" after the agent
   * is gone means a shell being matched against spinner patterns and wearing a
   * CC badge. The session is the only thing that knows the moment claude
   * returned, so it reports that itself rather than the host guessing from the
   * outside — pane_current_command cannot tell, since the wrapper shell is the
   * pane's process either way.
   *
   * @oneterm_label is deliberately NOT touched: the tab keeps its name. */
  const inner = cmd === 'claude'
    ? `${claudeCmd}; ${TTY_RESET}; ${TMUX} set-option -t ${name} @oneterm_cmd shell 2>/dev/null; ` +
      // a shell is on no provider or account: drop those badges along with the CC one
      `${TMUX} set-option -t ${name} -u @oneterm_provider 2>/dev/null; ` +
      `${TMUX} set-option -t ${name} -u @oneterm_account 2>/dev/null; ` +
      `echo; echo "[oneterm] claude exited — this tab is now a shell. ` +
      (account ? `Plain 'claude' here uses your MAIN login; to stay on this account, resume with ⌘⇧R."`
               : `run 'claude --continue' to pick up where you left off."`) +
      `; exec ${SHELL} -l`
    // `run` is the host's own one-off (adding an account), never a request's text
    : run ? `${run}; exec ${SHELL} -l` : `exec ${SHELL} -l`
  // -d: create detached, so creation never depends on a client being ready.
  // -e: the inner shell inherits the HOST's environment, not the attach
  //     client's — so ONETERM_* set at attach time never reached the shell.
  //     Stamp them at birth so scripts and hooks inside can tell where they are.
  /* The locale has to be stamped HERE, on the session itself.
   *
   * It was already set on the attach client (see the pty env below) and on the
   * host via the plist — which is why the DISPLAY always looked right and this
   * hid for so long. But a tmux session inherits from the tmux SERVER, not from
   * whoever asks for the session, and that server's environment has no LANG at
   * all. So every shell and every Claude Code inside oneterm has been running
   * under LC_CTYPE="C".
   *
   * Measured symptom: paste a table into Claude Code and "│" (UTF-8 e2 94 82)
   * comes back as "‚îÇ" — those same three bytes read one-at-a-time and
   * re-encoded, which is exactly what a C locale does to multibyte input. The
   * bytes on the wire were provably fine; the decoder at the far end was not.
   * zsh in the same session also refuses printf '│' with "character not
   * in range". */
  await tmux(['-u', 'new-session', '-d', '-s', name, '-c', cwd,
              '-e', `LANG=${LOCALE}`, '-e', `LC_ALL=${LOCALE}`,
              /* ONETERM_SESSION is what gates the agent-state hook: it is
                 registered globally in ~/.claude/settings.json and runs for
                 every Claude Code on the machine, so it exits immediately
                 unless it finds this. ONETERM_PORT tells it where to report,
                 so a non-default PORT still works. */
              '-e', 'ONETERM=1', '-e', `ONETERM_SESSION=${id}`,
              '-e', `ONETERM_PORT=${PORT}`,
              '-x', String(cols || 120), '-y', String(rows || 32),
              ...loginShell(inner)])
  const tabLabel = label || cwd.split('/').filter(Boolean).pop() || '~'
  await tmux(['set-option', '-t', name, '@oneterm_label', tabLabel])
  await tmux(['set-option', '-t', name, '@oneterm_cwd', cwd])
  await tmux(['set-option', '-t', name, '@oneterm_cmd', cmd])
  // shells have no such flag — never stamp a session with a badge that lies
  await tmux(['set-option', '-t', name, '@oneterm_skip',
              (skip && cmd === 'claude') ? '1' : '0'])
  if (provider === 'deepseek' && cmd === 'claude')
    await tmux(['set-option', '-t', name, '@oneterm_provider', 'deepseek'])
  if (account && cmd === 'claude')
    await tmux(['set-option', '-t', name, '@oneterm_account', account])
  // '' / undefined is Main: no option at all. Callers run inside layoutWrite,
  // so no poll sees the tab before it has its folder.
  if (folder) await tmux(['set-option', '-t', name, '@oneterm_folder', folder])
  /* A new session belongs at the TOP of the rail.
   *
   * This used to be Date.now() % 100000 — a five-digit number sitting next to
   * the 0, 10, 20… that dragging assigns, so every session you started landed
   * underneath everything you started days ago, which is the opposite of where
   * you are about to look. Place it above the current minimum instead.
   *
   * Only oneterm's own sessions count: `list-sessions` also returns whatever
   * else lives on this tmux server, and those report an EMPTY @oneterm_order,
   * which Number() reads as 0 and would drag the minimum to zero. */
  const orders = (await tmux(['list-sessions', '-F', `#{session_name}|~|#{@oneterm_order}`]))
    .split('\n')
    .filter(l => l.startsWith(PREFIX))
    .map(l => l.split('|~|')[1])
    .filter(v => v !== undefined && v !== '')
    .map(Number)
    .filter(Number.isFinite)
  const topOrder = orders.length ? Math.min(...orders) - 10 : 0
  await tmux(['set-option', '-t', name, '@oneterm_order', String(topOrder)])
  // Let the pane use the full client size rather than the smallest ever attached.
  await tmux(['set-option', '-t', name, 'window-size', 'latest'])
  await tmux(['set-option', '-t', name, 'status', 'off'])   // no tmux bar; our UI is the chrome
  await tmux(['set-option', '-t', name, 'mouse', 'on'])
  /* The other half of grabbing the mouse.
   *
   * `mouse on` is what makes the wheel scroll tmux's history, but it also
   * means tmux — not the browser — owns a DRAG. xterm.js stops doing local
   * selection and forwards the events; tmux runs copy-pipe-and-cancel, which
   * copies into a tmux paste buffer and immediately cancels copy mode. So the
   * highlight flashes, vanishes, and the system clipboard never changes: 919
   * buffers of abandoned drag attempts had piled up before anyone worked out
   * where the text was going. set-clipboard makes that same copy also emit
   * OSC 52, which the page turns into a real clipboard write.
   *
   * EXTERNAL, not on. Both forward tmux's own copy, which is all a drag needs.
   * 'on' also forwards OSC 52 that any PROGRAM prints — measured: a printf in
   * the pane reached the page and would have replaced the system clipboard.
   * So `cat` of an untrusted file, or a package's postinstall script, could
   * plant a command there for you to paste later. test/clipboard.test.mjs
   * proves both halves on the wire.
   *
   * It reads as a session option but tmux routes it to the SERVER, so setting
   * it per session is idempotent rather than wasteful — and it means a session
   * born before this existed gets it the moment any new one is created. */
  await tmux(['set-option', '-t', name, 'set-clipboard', 'external'])
  await tmux(['set-option', '-t', name, 'history-limit', '50000'])
  // tmux() swallows failures, so without this /new could hand back an id for a
  // session that was never created and the client would attach to nothing.
  const live = await tmux(['list-sessions', '-F', '#{session_name}'])
  if (!live.split('\n').includes(name))
    throw new Error(`tmux refused to create the session (cwd: ${cwd})`)
  return name
}

/* ── skills + projects: what the ⌘K palette searches ──────────────────────── */

const HOME = process.env.HOME
const DROPS = join(HOME, '.oneterm', 'drops')
const MAX_DROP = 64 * 1024 * 1024
const exists = (f) => access(f).then(() => true).catch(() => false)
async function readSkills() {
  // ~/.claude/skills/<name>/SKILL.md, plugin skills, and project-local ones.
  const roots = [join(HOME, '.claude/skills'), join(HOME, '.claude/plugins')]
  const out = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    const found = await tmuxlessFind(root, 'SKILL.md')
    for (const f of found) {
      try {
        const txt = await readFile(f, 'utf8')
        const meta = parseFrontmatter(txt)
        if (meta.name) out.push({ name: meta.name, desc: meta.description || '', path: f })
      } catch {}
    }
  }
  // ...and commands/*.md, which is where /commit, /code-review etc. actually
  // live. Indexing only SKILL.md hid the most-typed slash commands entirely.
  for (const root of [join(HOME, '.claude/commands'), join(HOME, '.claude/plugins')]) {
    if (!existsSync(root)) continue
    for (const f of await findMd(root)) {
      if (!/\/commands\//.test(f)) continue
      try {
        const txt = await readFile(f, 'utf8')
        const meta = parseFrontmatter(txt)
        const name = f.split('/').pop().replace(/\.md$/, '')
        const desc = meta.description
          || txt.replace(/^---[\s\S]*?---/, '').trim().split('\n')[0].replace(/^#+\s*/, '')
        out.push({ name, desc: (desc || '').slice(0, 160), path: f, kind: 'command' })
      } catch {}
    }
  }
  /* Project-level skills live in <project>/.claude/skills. Claude Code only
   * offers them while you are IN that project, so they are tagged with their
   * project and the client shows them only for a session whose cwd is inside
   * it — listing them globally would advertise skills that will not fire. */
  const projRoot = join(HOME, 'Projects')
  for (const f of await findUnder(projRoot, 'SKILL.md', 6)) {
    if (!/\/\.claude\/skills\//.test(f)) continue
    const project = f.slice(projRoot.length + 1).split('/')[0]
    if (project.startsWith('.')) continue
    try {
      const meta = parseFrontmatter(await readFile(f, 'utf8'))
      if (meta.name) out.push({ name: meta.name, desc: meta.description || '', path: f,
                                scope: 'project', project,
                                dir: join(projRoot, project) })
    } catch {}
  }

  /* Identity is not the name, and it is not the path either — it is
   * (scope, name) resolved to the BEST copy of that file.
   *
   * Two different files can share a name: a project /push shadows a global
   * /push, and both must survive so the viewer can tell them apart.
   * One file can appear under many paths: symlinked into ~/.claude/skills, and
   * cached by the plugin manager once per version — the cache holds seven
   * copies of /commit. Those are not seven skills.
   *
   * So: collapse symlinks by real path, then keep one per (scope, name),
   * preferring what the user actually owns over a marketplace copy over a
   * version cache. A symlinked global therefore outranks its project original,
   * which is the point of symlinking it in. */
  const rank = (f) =>
      f.startsWith(join(HOME, '.claude/skills')) || f.startsWith(join(HOME, '.claude/commands')) ? 0
    : f.includes('/plugins/marketplaces/') ? 1
    : f.includes('/plugins/cache/') ? 3
    : 2

  const byReal = new Map()
  for (const k of out) {
    const real = await realpath(k.path).catch(() => k.path)
    if (!byReal.has(real)) byReal.set(real, { ...k, real })
  }
  const best = new Map()
  for (const k of byReal.values()) {
    const key = (k.scope || 'global') + ':' + k.name
    const prev = best.get(key)
    if (!prev || rank(k.path) < rank(prev.path)) best.set(key, k)
  }
  const list = [...best.values()]
  for (const k of list) { readable.add(k.path); readable.add(k.real) }
  return list.sort((a, b) => a.name.localeCompare(b.name))
}

async function findUnder(root, filename, depth) {
  try {
    const { stdout } = await execFileP('find',
      ['-L', root, '-maxdepth', String(depth), '-name', filename], { maxBuffer: 8e6 })
    return stdout.split('\n').filter(Boolean)
  } catch { return [] }
}

/* Paths /skill is willing to read: an allowlist built from the index, so it can
 * never be talked into reading a file that is not a known skill. */
const readable = new Set()
let skillCache = { at: 0, data: null }
/* Built ON DEMAND and cached. It used to be filled as a side effect of the
 * /skills route, so a fresh host process refused every read until something
 * happened to list skills first. */
async function skillIndex() {
  if (Date.now() - skillCache.at < 30_000 && skillCache.data) return skillCache.data
  const data = await readSkills()
  skillCache = { at: Date.now(), data }
  return data
}

async function findMd(root) {
  try {
    const { stdout } = await execFileP('find', ['-L', root, '-name', '*.md', '-maxdepth', '6'],
                                       { maxBuffer: 8e6 })
    return stdout.split('\n').filter(Boolean)
  } catch { return [] }
}


/** Minimal YAML front-matter reader — handles plain scalars AND the `>` / `|`
 *  block forms, which several shipped skills use and a one-line regex reads
 *  as the literal string ">". */
function parseFrontmatter(txt){
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(txt)
  if (!m) return {}
  const lines = m[1].split(/\r?\n/)
  const out = {}
  for (let i = 0; i < lines.length; i++){
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i])
    if (!kv) continue
    const [, key] = kv
    let val = kv[2].trim()
    if (val === '>' || val === '|' || val === '>-' || val === '|-' || val === ''){
      const buf = []
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) buf.push(lines[++i].trim())
      val = buf.join(' ')
    }
    out[key] = val.replace(/^["']|["']$/g, '').trim()
  }
  return out
}

async function tmuxlessFind(root, filename) {
  try {
    // -L follows symlinks. Without it six of the user's global skills were
    // invisible, including the two they use to move work between machines.
    const { stdout } = await execFileP('find', ['-L', root, '-name', filename, '-maxdepth', '6'],
                                       { maxBuffer: 4e6 })
    return stdout.split('\n').filter(Boolean)
  } catch { return [] }
}

async function readProjects() {
  const base = join(HOME, 'Projects')
  try {
    const { stdout } = await execFileP('find', [base, '-maxdepth', '1', '-type', 'd'])
    const kids = stdout.split('\n').filter(p => p && p !== base)
      .map(p => ({ path: p, name: p.split('/').pop() }))
      .filter(p => !p.name.startsWith('.'))          // .claude, .playwright-mcp, ...
      .sort((a, b) => a.name.localeCompare(b.name))
    // The roots are real working directories too — listing only their children
    // made ~/Projects itself, the place you sit to work ACROSS projects,
    // unreachable from the picker.
    return [{ path: base, name: 'Projects', root: true },
            { path: HOME,  name: 'Home',     root: true },
            ...kids]
  } catch { return [] }
}

/** Is this an existing directory we can start a session in? */
async function isDir(f) {
  try { return (await stat(f)).isDirectory() } catch { return false }
}

/* ── http ─────────────────────────────────────────────────────────────────── */

const VENDOR = {
  '/vendor/xterm.js':        '@xterm/xterm/lib/xterm.js',
  '/vendor/xterm.css':       '@xterm/xterm/css/xterm.css',
  '/vendor/addon-fit.js':    '@xterm/addon-fit/lib/addon-fit.js',
  '/vendor/addon-canvas.js': '@xterm/addon-canvas/lib/addon-canvas.js',
  '/vendor/addon-search.js': '@xterm/addon-search/lib/addon-search.js',
}
const TYPES = { '.html':'text/html', '.css':'text/css', '.js':'text/javascript', '.mjs':'text/javascript',
                '.json':'application/json', '.png':'image/png', '.svg':'image/svg+xml',
                '.woff2':'font/woff2' }

const json = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** true = the Mac stays awake (lid closed too), false = it may sleep, null = unknown. */
async function readSleep() {
  try { return parseSleepDisabled((await execFileP(PMSET, ['-g'], { timeout: 5_000 })).stdout) }
  catch { return null }
}

/* The rail order is @oneterm_order on each session, spaced by ten. One writer,
   so a drag and a branch cannot disagree about what the spacing means. */
async function writeOrder(ids) {
  for (let i = 0; i < ids.length; i++)
    await tmux(['set-option', '-t', PREFIX + ids[i], '@oneterm_order', String(i * 10)])
}

const server = createServer(async (req, res) => {
  try { await route(req, res) }
  catch (e) {
    // An async route that throws becomes an unhandled rejection, and node exits
    // on those by default. That is the classic "the localhost server just died"
    // — one malformed request, gone. Contain it here instead.
    console.error('[route error]', req.url, e?.message)
    if (!res.headersSent) res.writeHead(500, {'content-type':'application/json'})
    res.end(JSON.stringify({ error: String(e?.message ?? e) }))
  } finally {
    // The write is done (or failed): nothing read while it ran may be cached.
    try { if (LAYOUT_MUTATIONS.has(new URL(req.url, 'http://x').pathname)) layoutChanged() } catch {}
  }
})

/* The host binds 127.0.0.1, which sounds like a security boundary and is not:
 * your browser is INSIDE that perimeter. Without these checks any page in any
 * tab could fire <img src="http://localhost:7331/new?cmd=claude&skip=1"> and
 * start a real Claude Code process with --dangerously-skip-permissions on this
 * machine, silently. An absent Host match also allows DNS rebinding. */
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`,
])
const MUTATIONS = new Set(['/new', '/kill', '/rename', '/reorder', '/drop', '/clientlog',
                           '/agent-event', '/branch', '/sleep/set', '/sleep/setup', '/accounts/add',
                           '/file', '/folder/new', '/folder/rename', '/folder/delete', '/folder/reorder',
                           '/now/add', '/now/drop', '/now/order', '/restore', '/reopen', '/scroll-to', '/scroll-cancel'])

function guard(req, res) {
  if (!LOCAL_HOST.test(req.headers.host || '')) {
    res.writeHead(403, {'content-type':'application/json'})
    res.end(JSON.stringify({ error: 'bad_host' })); return false
  }
  const origin = req.headers.origin
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    res.writeHead(403, {'content-type':'application/json'})
    res.end(JSON.stringify({ error: 'forbidden_origin' })); return false
  }
  return true
}

async function route(req, res) {
  if (!guard(req, res)) return
  const url = new URL(req.url, `http://${req.headers.host}`)
  const p = url.pathname

  // Anything that changes state must be a POST: a GET is reachable from an
  // <img>, a <script> or a stylesheet, none of which a CSRF check can see.
  if (MUTATIONS.has(p) && req.method !== 'POST') {
    res.writeHead(405, {'content-type':'application/json', 'allow':'POST'})
    return res.end(JSON.stringify({ error: 'use_post' }))
  }
  // Every successful mutation may change the rail snapshot; debounced, so a
  // burst (a restore, a drag, status-line events) writes once.
  if (MUTATIONS.has(p)) res.on('finish', () => { if (res.statusCode < 400) scheduleSnapshot() })

  if (p === '/health')   return json(res, { ok: true, tmux: TMUX, pid: process.pid })
  /* `?folders=1` asks for the folder list too, from the same read: a page that
     fetched the two separately could see a new folder's first tab in Main for
     one poll. The list is taken AFTER the sessions, so it is never older than
     them — the only way the two can disagree is a folder deleted in between,
     which puts its tabs in Main either way. Plain /sessions stays a bare array
     for the pages already open. */
  if (p === '/sessions') {
    const data = await sessionsCached()
    // …and the account names (never tokens), for the badges and the picker.
    return json(res, url.searchParams.get('folders') === '1'
      ? { sessions: data, folders: folderStore.get(), accounts: readAccounts(ACCOUNTS_FILE),
          now: nowStore.get(), restorable: restorableCount(data),
          closed: snapStore.get().closed.map(e => ({ key: e.key, label: e.label, cwd: e.cwd, cmd: e.cmd,
            provider: e.provider, account: e.account, folder: e.folder, closedAt: e.closedAt })) } : data)
  }
  if (p === '/messages') {
    const id = url.searchParams.get('id') || ''
    const s = (await listSessions()).find(x => x.id === id)
    if (!s) return json(res, { error: 'no_such_session' }, 404)
    const none = { messages: [], total: 0, links: [] }
    if (s.cmd !== 'claude') return json(res, none)
    const transcript = await transcriptForSession(id)
    if (!transcript) return json(res, none)
    const cache = await transcriptMessages(transcript)
    return json(res, { messages: cache.messages.map(m => ({ i: m.n, at: m.at, preview: m.preview, text: m.text })),
                        total: cache.total, links: newestLinks(cache) })
  }
  if (p === '/scroll-to') {
    const id = url.searchParams.get('id') || ''
    const idx = Number(url.searchParams.get('i'))
    const s = (await listSessions()).find(x => x.id === id)
    if (!s) return json(res, { error: 'no_such_session' }, 404)
    if (s.cmd !== 'claude') return json(res, { error: 'not_claude' }, 400)
    const transcript = await transcriptForSession(id)
    if (!transcript) return json(res, { error: 'no_transcript' }, 404)
    const hit = findPrompt(await transcriptMessages(transcript), idx)
    if (!hit) return json(res, { error: 'no_such_message' }, 404)
    const run = () => scrollToAnchor(s.name, hit.msg.anchor, hit.msg.exact, hit.rank, hit.unique)
    const r = await (scrollChain = scrollChain.then(run, run))
    return json(res, r)
  }
  if (p === '/scroll-cancel') {
    scrollCancelGen++
    return json(res, { ok: true })
  }
  if (p === '/skills')   return json(res, await skillIndex())
  if (p === '/projects') return json(res, await readProjects())
  if (p === '/conversations') return json(res, await readConversations())

  if (MUTATIONS.has(p)) sessionCache = { at: 0, data: null }
  if (LAYOUT_MUTATIONS.has(p)) layoutChanged()
  /* Claude Code's own lifecycle events, relayed by hooks/oneterm-agent-state.sh.
   * Already behind the same guard as every mutation: POST only, Host and Origin
   * allowlisted, so a random page cannot forge a session's state. */
  if (p === '/agent-event') {
    const chunks = []; let n = 0
    for await (const c of req) { chunks.push(c); n += c.length; if (n > 8192) { req.resume(); break } }
    let m = null
    try { m = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
    // Validate the id shape: it becomes a Map key and a filename-safe value,
    // and an unbounded key space is how a long-lived process grows forever.
    if (!m || typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(m.id)) {
      res.writeHead(400, {'content-type':'application/json'})
      return res.end(JSON.stringify({ error: 'bad_event' }))
    }
    /* These two are rendered into the rail and persisted to disk, so bound
       them here rather than trusting the sender. Anything local can POST to
       this route, and an unbounded model string would be drawn into the DOM
       and written back out to agent-state.json on every restart. */
    if (m.ctxPct !== undefined) {
      const n = Math.round(Number(m.ctxPct))
      m.ctxPct = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : undefined
    }
    if (m.model !== undefined) m.model = String(m.model).replace(/\s+/g, ' ').trim().slice(0, 24)
    // Why the event fired — SessionStart's source, SessionEnd's reason, a
    // compaction's trigger. Logged only, and only in a shape that cannot
    // smuggle anything into a log line.
    m.detail = /^[a-z_]{1,24}$/.test(m.detail ?? '') ? m.detail : undefined
    /* Rebuild the limits object from scratch rather than forwarding what was
       sent: only these three windows are known, only two numbers each, and
       both are drawn into the DOM and persisted. An unbounded object here
       would grow agent-state.json for the life of the machine. */
    if (m.limits && typeof m.limits === 'object') {
      const clean = {}
      for (const k of ['five_hour', 'seven_day', 'spend_limit']) {
        const w = m.limits[k]
        if (!w || typeof w !== 'object') continue
        const pct = Math.round(Number(w.pct))
        const resets = Math.round(Number(w.resets))
        if (!Number.isFinite(pct)) continue
        clean[k] = { pct: Math.max(0, Math.min(100, pct)),
                     resets: Number.isFinite(resets) && resets > 0 ? resets : 0 }
      }
      m.limits = clean
    }
    m.account = validAccount(m.account) ? m.account : ''
    applyAgentEvent(m)
    return json(res, { ok: true })
  }

  /* The chime decision is made in the browser; the state flip that caused it is
   * made here. Posting the decision back puts both in ONE log on ONE clock, so
   * a stray sound can be read off rather than reasoned about. */
  if (p === '/clientlog') {
    const chunks = []; let n = 0
    // push THEN check: testing first meant a single chunk over the cap left
    // chunks empty and logged a blank line. resume() drains the rest rather
    // than abandoning the request body mid-read.
    for await (const c of req) { chunks.push(c); n += c.length; if (n > 4096) { req.resume(); break } }
    const body = Buffer.concat(chunks).toString('utf8').slice(0, 600).replace(/\s+/g, ' ')
    console.log(`[${body.includes('"kind":"error"') ? 'client-error' : 'chime'}] ${body}`)
    return json(res, { ok: true })
  }

  /* Drag-and-drop parity with a native terminal. A browser never exposes a
   * dropped file's real path — by design — so the bytes come to us, we write
   * them somewhere stable, and the client types THAT path into the session.
   * Same end result: you drop a screenshot, the agent gets a path it can read. */
  if (p === '/drop') {
    const raw  = (url.searchParams.get('name') || 'file').split(/[\\/]/).pop()
    /* Keep the name. This used to whitelist [A-Za-z0-9._-], which turns every
       letter of a Cyrillic filename into an underscore — a FigJam export came
       through as twenty underscores and "-2.jam". The client shell-quotes the
       path before typing it, so spaces and any script are safe end to end;
       what actually needs removing is control characters, path separators
       (already split off above), the characters Windows refuses in a name,
       and a leading dot that would hide the file or spell "..". */
    const safe = (raw
      .replace(/[\p{Cc}\p{Cf}\\/:*?"<>|]/gu, '_')
      .replace(/^\.+/, '')
      .trim() || 'file').slice(0, 120)
    const dir  = join(DROPS, new Date().toISOString().slice(0, 10))
    await mkdir(dir, { recursive: true })

    const chunks = []; let size = 0
    for await (const c of req) {
      size += c.length
      if (size > MAX_DROP) {                    // don't let a stray drop fill the disk
        res.writeHead(413, {'content-type':'application/json'})
        return res.end(JSON.stringify({ error: 'too_large', limit: MAX_DROP }))
      }
      chunks.push(c)
    }
    if (!size) { res.writeHead(400); return res.end(JSON.stringify({ error: 'empty' })) }

    // never clobber an earlier drop of the same name
    const dot = safe.lastIndexOf('.')
    const stem = dot > 0 ? safe.slice(0, dot) : safe
    const ext  = dot > 0 ? safe.slice(dot) : ''
    let target = join(dir, safe)
    for (let n = 1; await exists(target); n++) target = join(dir, `${stem}-${n}${ext}`)

    await writeFile(target, Buffer.concat(chunks))
    console.log(`[drop] ${target} (${size} bytes)`)
    return json(res, { path: target, bytes: size })
  }
  if (p === '/skill') {
    const f = url.searchParams.get('path') || ''
    await skillIndex()                            // make sure the allowlist exists
    if (!readable.has(f)) {                       // not in the index → not readable
      res.writeHead(404, {'content-type':'application/json'})
      return res.end(JSON.stringify({ error: 'unknown_skill' }))
    }
    try {
      const text = await readFile(f, 'utf8')
      return json(res, { path: f, text })
    } catch (e) {
      res.writeHead(404, {'content-type':'application/json'})
      return res.end(JSON.stringify({ error: String(e.message) }))
    }
  }
  /* ── Now ───────────────────────────────────────────────────────────────────
     /now/add puts tabs at the top of Now, /now/drop takes them out (the tabs
     stay open, in their folders), /now/order is a drag inside Now. Each names
     only the tabs it is about and is worked out here on the list as it is now,
     so a window with a list 1.5s old cannot undo another window's change. Ids
     whose tab has gone are pruned on every write. */
  if (p === '/now/add' || p === '/now/drop' || p === '/now/order') {
    const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean)
    if (!ids.length || !ids.every(validTab) || new Set(ids).size !== ids.length) return json(res, { error: 'bad_ids' }, 400)
    const out = await layoutWrite(async () => {
      const live = new Set((await listSessions()).map(s => s.id))
      /* No tab at all is a failed read (tmux() answers '' on error), never "every tab
         closed": pruning against it would empty Now. Refuse and change nothing. */
      if (!live.size) return { error: 'no_tabs' }
      const cur = nowStore.get()
      // a drag made on a list another window has since changed: refused, the page re-reads
      if (p === '/now/order' && !ids.every(id => cur.includes(id))) return { error: 'stale_order' }
      const after = url.searchParams.get('after')
      const next = p === '/now/add' ? addNow(cur, ids, live, validTab(after) ? after : null)
                 : p === '/now/drop' ? dropNow(cur, ids, live)
                 : orderNow(cur, ids, live)
      if (p === '/now/add' && !ids.some(id => live.has(id))) return { error: 'no_such_tab' }
      if (!next) return { ok: true, changed: false, now: cur }
      await nowStore.save(next)
      return { ok: true, changed: true, now: next }
    })
    return out.error ? json(res, out, 409) : json(res, out)
  }
  /* ── folders ───────────────────────────────────────────────────────────────
     The list is a file (folderStore); a tab's folder is its @oneterm_folder.
     Every change runs inside layoutWrite, so a read never sees half of one. */
  if (p === '/folder/new') {
    const name = url.searchParams.get('name') ?? ''
    if (!cleanName(name)) return json(res, { error: 'bad_name' }, 400)
    const made = await layoutWrite(async () => {
      const m = addFolder(folderStore.get(), name)
      if (m) await folderStore.save(m.folders)
      return m
    })
    return made ? json(res, { id: made.id }) : json(res, { error: 'too_many' }, 409)
  }
  if (p === '/folder/rename') {
    const id = url.searchParams.get('id') ?? '', name = url.searchParams.get('name') ?? ''
    if (!validFolder(id)) return json(res, { error: 'bad_folder' }, 400)
    if (!cleanName(name)) return json(res, { error: 'bad_name' }, 400)
    const done = await layoutWrite(async () => {
      const next = renameFolder(folderStore.get(), id, name)
      if (next) await folderStore.save(next)
      return !!next
    })
    return done ? json(res, { ok: true }) : json(res, { error: 'no_such_folder' }, 404)
  }
  if (p === '/folder/delete') {
    const id = url.searchParams.get('id') ?? ''
    if (!validFolder(id)) return json(res, { error: 'bad_folder' }, 400)
    /* Its tabs go back to Main in the same step the folder goes — never a
       window where they point at nothing, and never a tab closed. They go as
       one block (dissolveFolder), so a group that was a run inside the folder
       is still a run in Main, however the folder's tabs were spread through
       the one global order. */
    await layoutWrite(async () => {
      const reg = folderStore.get()
      if (!reg.some(f => f.id === id)) return
      const list = await listSessions()
      const r = dissolveFolder(list, reg, id)
      if (r) {
        await writeOrder(r.ids)
        const by = new Map(list.map(s => [s.id, s]))
        for (let i = 0; i < r.ids.length; i++) {
          const s = by.get(r.ids[i])
          if ((s.group ?? '') !== r.groups[i])
            await tmux(r.groups[i] ? ['set-option', '-t', PREFIX + s.id, '@oneterm_group', r.groups[i]]
                                   : ['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_group'])
          if (s.folder === id) await tmux(['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_folder'])
        }
      }
      await folderStore.save(deleteFolder(reg, id))
    })
    return json(res, { ok: true })
  }
  if (p === '/folder/reorder') {
    const id = url.searchParams.get('id') ?? '', before = url.searchParams.get('before') || null
    if (!validFolder(id) || (before !== null && !validFolder(before))) return json(res, { error: 'bad_folder' }, 400)
    const done = await layoutWrite(async () => {
      const next = moveFolder(folderStore.get(), id, before)
      if (next) await folderStore.save(next)
      return !!next
    })
    return done ? json(res, { ok: true }) : json(res, { error: 'no_such_folder' }, 404)
  }
  /* Filing: move tabs into a folder ('' = Main). Its OWN route, not a field on
     /reorder: a window working from a list 1.5s old that sent every tab's folder
     would undo another window's move. This names only the tabs moved, and the
     result is worked out HERE, on the state as it is now, by the same function
     the page painted its guess with. */
  if (p === '/file') {
    const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean)
    const folder = url.searchParams.get('folder') ?? ''
    if (folder !== '' && !validFolder(folder)) return json(res, { error: 'bad_folder' }, 400)
    if (!ids.length) return json(res, { error: 'bad_ids' }, 400)
    const out = await layoutWrite(async () => {
      const list = await listSessions()
      if (!ids.every(id => list.some(s => s.id === id))) return { error: 'no_such_tab' }
      const r = fileTabs(list, folderStore.get(), ids, folder)
      if (!r) return { ok: true, changed: false }
      await writeOrder(r.ids)
      const by = new Map(list.map(s => [s.id, s]))
      for (let i = 0; i < r.ids.length; i++) {
        const s = by.get(r.ids[i]), moved = ids.includes(s.id)
        if ((s.group ?? '') !== r.groups[i])
          await tmux(r.groups[i] ? ['set-option', '-t', PREFIX + s.id, '@oneterm_group', r.groups[i]]
                                 : ['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_group'])
        if (moved && (s.folder ?? '') !== r.folder)
          await tmux(r.folder ? ['set-option', '-t', PREFIX + s.id, '@oneterm_folder', r.folder]
                              : ['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_folder'])
      }
      return { ok: true, changed: true }
    })
    return out.error ? json(res, out, 409) : json(res, out)
  }
  if (p === '/reorder') {
    const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean)
    /* Groups ride along as a list parallel to ids, '' for none. WITHOUT the
       parameter this is the old route exactly: a page loaded before groups
       existed, still open in some window, reorders without wiping them. A bad
       list is refused before anything is written — half a layout is worse
       than none. */
    const raw = url.searchParams.get('groups')
    const groups = raw === null ? null : raw.split(',')
    if (groups && (groups.length !== ids.length || !groups.every(g => g === '' || validGroup(g))))
      return json(res, { error: 'bad_groups' }, 400)
    await layoutWrite(async () => {
      await writeOrder(ids)
      if (!groups) return
      const was = new Map((await listSessions()).map(s => [s.id, s.group ?? '']))
      for (let i = 0; i < ids.length; i++) {
        if (!was.has(ids[i]) || was.get(ids[i]) === groups[i]) continue   // only what changed
        await tmux(groups[i]
          ? ['set-option', '-t', PREFIX + ids[i], '@oneterm_group', groups[i]]
          : ['set-option', '-u', '-t', PREFIX + ids[i], '@oneterm_group'])
      }
      /* The page sends the list it last saw. If another window filed a tab since,
         that list can split a group in the folder it went to. Whatever the page
         meant, the host never leaves a group that breaks the rule: it dissolves. */
      const now = await listSessions()
      const bad = brokenGroups(now, folderStore.get())
      if (bad.size) for (const s of now)
        if (bad.has(s.group)) await tmux(['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_group'])
    })
    return json(res, { ok: true })
  }
  if (p === '/rename') {
    const id = url.searchParams.get('id')
    /* The row format is delimiter-separated, so a label containing the
     * delimiter shifts every field after it — a rename could forge the cwd and
     * cmd the UI displays, undoing the whole point of reporting the LIVE path. */
    const label = (url.searchParams.get('label') || '')
      .replace(/[\r\n]+/g, ' ').split('|~|').join('/').slice(0, 60).trim()
    if (id && label) await tmux(['set-option', '-t', PREFIX + id, '@oneterm_label', label])
    return json(res, { ok: true })
  }
  if (p === '/kill' && url.searchParams.get('id')) {
    const id = url.searchParams.get('id')
    pendingKills.add(id)
    await tmux(['kill-session', '-t', PREFIX + id])
    // Record the close now, not on the debounce: a tab you closed on purpose
    // must not come back as "missing" after a crash a second later.
    await layoutWrite(flushSnapshot)
    return json(res, { ok: true })
  }
  if (p === '/resolve') {
    // expand ~ and check it before the client offers it as a destination
    let f = (url.searchParams.get('path') || '').trim()
    if (f.startsWith('~')) f = join(HOME, f.slice(1))
    if (!f.startsWith('/')) return json(res, { ok: false })
    return json(res, { ok: await isDir(f), path: f })
  }
  if (p === '/new') {
    const q = url.searchParams
    const id = 's' + Date.now().toString(36)
    const wantCwd = q.get('cwd') || HOME
    if (!(await isDir(wantCwd))) {
      res.writeHead(400, {'content-type':'application/json'})
      return res.end(JSON.stringify({ error: 'no_such_directory', cwd: wantCwd }))
    }
    /* A conversation id reaches the command line, so it is validated to the
       shape Claude Code actually mints and nothing looser. Anything else here
       would be shell injection with extra steps. */
    const resume = q.get('resume')
    if (resume && !CONV_ID.test(resume)) {
      res.writeHead(400, {'content-type':'application/json'})
      return res.end(JSON.stringify({ error: 'bad_resume_id' }))
    }
    /* The folder the tab opens in (the page sends the one it is viewing). None
       is Main, as is a well-formed id that no longer exists; a malformed one is
       refused BEFORE anything is created. */
    const wantFolder = q.get('folder') ?? ''
    if (wantFolder !== '' && !validFolder(wantFolder)) return json(res, { error: 'bad_folder' }, 400)
    /* "DeepSeek" is a claude tab on another API, not a third command: every
       rule keyed on cmd === 'claude' (state, chimes, branch, the CC tag) must
       keep applying to it. The page asks for cmd=deepseek; it is stored as
       cmd claude + provider deepseek. */
    const deepseek = q.get('cmd') === 'deepseek'
    if (deepseek && !existsSync(DEEPSEEK_BIN)) {
      res.writeHead(400, {'content-type':'application/json'})
      return res.end(JSON.stringify({ error: 'no_deepseek_launcher' }))
    }
    /* An account that is not there is refused, never swapped for the main
       login: that would spend the quota the user did not pick. */
    const account = q.get('cmd') === 'claude' ? q.get('account') || undefined : undefined
    if (account && !knownAccount(account)) return json(res, { error: 'no_such_account' }, 400)
    // Inside layoutWrite, so a poll cannot see the tab a moment before its folder.
    await layoutWrite(() => createSession({ id, cmd: deepseek ? 'claude' : (q.get('cmd') || 'shell'),
      cwd: q.get('cwd') || HOME, cols: Number(q.get('cols')), rows: Number(q.get('rows')),
      skip: q.get('skip') === '1', resume, provider: deepseek ? 'deepseek' : undefined, account,
      folder: folderOf({ folder: wantFolder }, folderStore.get()) }))
    return json(res, { id })
  }

  /* Restore all missing snapshot tabs in one go — the button after a crash,
     reboot or accidental tmux death. Each tab comes back with its saved cwd,
     label, folder, group, permissions, provider/account and conversation. */
  if (p === '/restore') {
    const preLive = await sessionsCached()
    const preLiveIds = new Set(preLive.map(s => s.id))
    if (!snapStore.get().tabs.some(e => !e.id || !preLiveIds.has(e.id)))
      return json(res, { ok: true, created: 0, skipped: [] })
    const created = new Map(), skipped = []
    await layoutWrite(async () => {
      /* Re-read inside the lock: two windows clicking Restore together must
         not both create the same missing tabs. */
      const liveIds = new Set((await listSessions()).map(s => s.id))
      const missing = snapStore.get().tabs.filter(e => !e.id || !liveIds.has(e.id))
      if (!missing.length) return
      const taken = new Set(liveIds)
      const mint = () => {
        let t = Date.now(), id
        do { id = 's' + t.toString(36); t++ } while (taken.has(id) || !validTab(id))
        taken.add(id)
        return id
      }
      for (const e of missing){
        if (!(await isDir(e.cwd))) { skipped.push({ key: e.key, label: e.label, why: 'no_such_directory' }); continue }
        if (e.cmd === 'claude' && e.provider === 'deepseek' && !existsSync(DEEPSEEK_BIN)) {
          skipped.push({ key: e.key, label: e.label, why: 'no_deepseek_launcher' }); continue
        }
        if (e.cmd === 'claude' && e.account && !knownAccount(e.account)) {
          skipped.push({ key: e.key, label: e.label, why: 'no_such_account' }); continue
        }
        const id = mint()
        const deepseek = e.cmd === 'claude' && e.provider === 'deepseek'
        const account = e.cmd === 'claude' ? (e.account || undefined) : undefined
        const resume = e.cmd === 'claude' && e.conv && CONV_ID.test(e.conv) ? e.conv : undefined
        try {
          await createSession({ id, cmd: e.cmd === 'claude' ? 'claude' : 'shell', cwd: e.cwd,
            skip: e.skip, resume, provider: deepseek ? 'deepseek' : undefined, account,
            folder: folderOf({ folder: e.folder ?? '' }, folderStore.get()), label: e.label })
          if (e.group) await tmux(['set-option', '-t', PREFIX + id, '@oneterm_group', e.group])
          if (resume) pendingConv.set(id, resume)
          created.set(e.key, id)
        } catch (err) {
          skipped.push({ key: e.key, label: e.label, why: String(err?.message ?? err) })
        }
      }
      const snap = snapStore.get()
      const skippedKeys = new Set(skipped.map(x => x.key))
      if (!created.size && !skippedKeys.size) return
      const liveNowSet = new Set((await listSessions()).map(s => s.id))
      const entryId = new Map(snap.tabs.map(e => [e.key, created.get(e.key) ?? e.id]))
      if (created.size) {
        const snapshotIds = new Set(snap.tabs.map(e => entryId.get(e.key)).filter(id => id && liveNowSet.has(id)))
        const extras = [...liveNowSet].filter(id => !snapshotIds.has(id))
        const ordered = [...extras, ...snap.tabs.map(e => entryId.get(e.key)).filter(id => id && liveNowSet.has(id))]
        const unique = [...new Set(ordered)]
        if (unique.length) await writeOrder(unique)
        const after = await listSessions()
        const bad = brokenGroups(after, folderStore.get())
        if (bad.size) for (const s of after)
          if (bad.has(s.group)) await tmux(['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_group'])
      }
      /* Skipped entries cannot come back (folder, account or launcher gone):
         drop them so the Restore count does not stick forever. */
      const nextTabs = snap.tabs
        .filter(e => !skippedKeys.has(e.key))
        .map(e => created.has(e.key) ? { ...e, id: created.get(e.key) } : e)
      const nextNowKeys = snap.now.filter(k => !skippedKeys.has(k))
      await snapStore.save({ tabs: nextTabs, now: nextNowKeys, closed: snap.closed })
      const mapped = nextNowKeys.map(k => entryId.get(k)).filter(id => id && liveNowSet.has(id))
      const curLive = nowStore.get().filter(id => liveNowSet.has(id) && !mapped.includes(id))
      const nextNow = [...new Set([...mapped, ...curLive])]
      if (JSON.stringify(nextNow) !== JSON.stringify(nowStore.get())) await nowStore.save(nextNow)
    })
    return json(res, { ok: true, created: created.size, skipped })
  }

  /* Reopen a recently closed tab by its snapshot key, or all of them when no
     key is given. Same rules as /restore: the saved folder, group, account,
     provider and conversation come back; a tab that can no longer be created
     is skipped with a reason rather than silently swapped to another account. */
  if (p === '/reopen') {
    const key = url.searchParams.get('key') || ''
    const created = [], skipped = []
    await layoutWrite(async () => {
      const snap = snapStore.get()
      const picks = key ? snap.closed.filter(e => e.key === key) : snap.closed.slice()
      if (!picks.length) return
      const liveIds = new Set((await listSessions()).map(s => s.id))
      const taken = new Set(liveIds)
      const mint = () => {
        let t = Date.now(), id
        do { id = 's' + t.toString(36); t++ } while (taken.has(id) || !validTab(id))
        taken.add(id)
        return id
      }
      for (const e of picks){
        if (!(await isDir(e.cwd))) { skipped.push({ key: e.key, label: e.label, why: 'no_such_directory' }); continue }
        if (e.cmd === 'claude' && e.provider === 'deepseek' && !existsSync(DEEPSEEK_BIN)) {
          skipped.push({ key: e.key, label: e.label, why: 'no_deepseek_launcher' }); continue
        }
        if (e.cmd === 'claude' && e.account && !knownAccount(e.account)) {
          skipped.push({ key: e.key, label: e.label, why: 'no_such_account' }); continue
        }
        const id = mint()
        const deepseek = e.cmd === 'claude' && e.provider === 'deepseek'
        const account = e.cmd === 'claude' ? (e.account || undefined) : undefined
        const resume = e.cmd === 'claude' && e.conv && CONV_ID.test(e.conv) ? e.conv : undefined
        try {
          await createSession({ id, cmd: e.cmd === 'claude' ? 'claude' : 'shell', cwd: e.cwd,
            skip: e.skip, resume, provider: deepseek ? 'deepseek' : undefined, account,
            folder: folderOf({ folder: e.folder ?? '' }, folderStore.get()), label: e.label })
          if (e.group) await tmux(['set-option', '-t', PREFIX + id, '@oneterm_group', e.group])
          if (resume) pendingConv.set(id, resume)
          created.push({ key: e.key, id })
        } catch (err) {
          skipped.push({ key: e.key, label: e.label, why: String(err?.message ?? err) })
        }
      }
      const doneKeys = new Set([...created.map(x => x.key), ...skipped.map(x => x.key)])
      if (!doneKeys.size) return
      if (created.length){
        const liveNow = (await listSessions()).map(s => s.id)
        const liveSet = new Set(liveNow)
        const restoredIds = created.map(x => x.id).filter(id => liveSet.has(id))
        const ordered = [...restoredIds, ...liveNow.filter(id => !restoredIds.includes(id))]
        if (ordered.length) await writeOrder([...new Set(ordered)])
        const after = await listSessions()
        const bad = brokenGroups(after, folderStore.get())
        if (bad.size) for (const s of after)
          if (bad.has(s.group)) await tmux(['set-option', '-u', '-t', PREFIX + s.id, '@oneterm_group'])
      }
      const nextClosed = snap.closed.filter(e => !doneKeys.has(e.key))
      await snapStore.save({ tabs: snap.tabs, now: snap.now, closed: nextClosed })
    })
    const hit = key ? created.find(x => x.key === key)?.id : null
    return json(res, { ok: true, created: created.length, id: hit ?? created[0]?.id ?? null, skipped })
  }

  /* Signing in is interactive, so it gets a tab: the script asks for a name,
     runs `claude setup-token` and saves the token to the Keychain. */
  if (p === '/accounts/add') {
    const q = url.searchParams
    const id = 's' + Date.now().toString(36)
    const wantFolder = q.get('folder') ?? ''
    if (wantFolder !== '' && !validFolder(wantFolder)) return json(res, { error: 'bad_folder' }, 400)
    await layoutWrite(() => createSession({ id, cmd: 'shell', cwd: HOME, label: 'add account',
      cols: Number(q.get('cols')), rows: Number(q.get('rows')),
      folder: folderOf({ folder: wantFolder }, folderStore.get()),
      run: `ONETERM_TMUX=${shq(TMUX)} ONETERM_ACCOUNTS_FILE=${shq(ACCOUNTS_FILE)} ` +
           `${shq(process.execPath)} ${shq(ADD_ACCOUNT_BIN)}` }))
    return json(res, { id })
  }

  /* The awake switch. The state is READ from pmset on every ask, never kept
   * here: the host owns nothing, and a flip made in a terminal has to show up
   * in the rail rather than be contradicted by it. */
  if (p === '/sleep') return json(res, { disabled: await readSleep() })
  if (p === '/sleep/set') {
    const on = url.searchParams.get('on')
    if (on !== '0' && on !== '1') return json(res, { error: 'bad_value' }, 400)
    try {
      /* -n: never prompt. Without the sudoers rule sudo would otherwise sit
         waiting for a password nobody can type, holding this request open. */
      await execFileP('/usr/bin/sudo', ['-n', PMSET, ...pmsetArgs(on === '1')], { timeout: 10_000 })
    } catch (e) {
      const setup = /password is required|not allowed|a terminal is required/i.test(e?.stderr ?? '')
      if (!setup) console.error('[sleep] pmset failed:', (e?.stderr || e?.message || '').trim())
      return json(res, { error: setup ? 'needs_setup' : 'pmset_failed',
                         fix: join(ROOT, 'bin', 'install-sleep-switch.sh'),
                         disabled: await readSleep() }, setup ? 409 : 500)
    }
    console.log(`[sleep] disablesleep ${on}`)
    return json(res, { disabled: await readSleep() })
  }
  /* First-click setup: the macOS administrator dialog, then the sudoers rule
   * installed as root. The dialog IS the consent — nothing is written unless
   * you type your password into it — and the request simply stays open while
   * it is on screen. The rule is for the account this host runs as. */
  if (p === '/sleep/setup') {
    let rule
    try { rule = sudoersRule(userInfo().username) }
    catch { return json(res, { error: 'setup_failed' }, 500) }
    try {
      await execFileP('/usr/bin/osascript', osascriptArgs(rootInstallCommand(rule),
        'oneterm wants to let its awake switch keep this Mac running with the lid closed.'),
        { timeout: 180_000 })
    } catch (e) {
      // -128 is AppleScript's "User canceled." — a choice, not a failure.
      const cancelled = /-128|cancel/i.test(`${e?.stderr ?? ''}`)
      if (!cancelled) console.error('[sleep] setup failed:', (e?.stderr || e?.message || '').trim())
      return json(res, { error: cancelled ? 'setup_cancelled' : 'setup_failed',
                         fix: join(ROOT, 'bin', 'install-sleep-switch.sh') }, cancelled ? 409 : 500)
    }
    console.log('[sleep] sudoers rule installed through the password dialog')
    return json(res, { ok: true })
  }

  /* A branch: a new tab holding a copy of an existing one. A Claude tab is
   * forked — `claude --resume <id> --fork-session`, the conversation's own
   * cwd, the parent's permission mode — and a shell tab gets a fresh shell in
   * the same live folder. Every refusal happens BEFORE anything is created, so
   * a failed branch never leaves a half-made tab in the rail. */
  if (p === '/branch') {
    const q = url.searchParams
    const list = await listSessions()
    const parent = list.find(s => s.id === q.get('id'))
    if (!parent) return json(res, { error: 'no_such_session' }, 404)

    let cwd = parent.cwd, resume = null, source = null
    if (parent.cmd === 'claude') {
      /* The hook stamps the transcript on every turn and on SessionStart —
         including the one /clear fires — so this names the conversation the
         tab is in NOW. The id comes from the filename and the cwd from the
         file: `claude --resume` finds a conversation by its project folder,
         so the tab's live path would be the wrong question.

         …unless the tab is a branch nobody has typed into yet. Claude Code
         names a fork's transcript at SessionStart but only WRITES it on the
         first message, so there is nothing on disk to read — and branching a
         branch used to be refused as "nothing to branch". Until that first
         message the branch is exactly its source as of the fork, so fall back
         to the transcript it was forked from. Chains work the same way: the
         new branch records the source that was really used.

         …but only while that source still ENDS where it did at the fork. The
         path alone is not a snapshot: a live parent keeps talking into the
         same file, and resuming it later handed the new tab turns the branch
         never had — silently, which is the worst way to be wrong. So each
         branch also records the message its source ended on, and a source
         that has moved past it is refused with a reason instead. */
      const own = hookState.get(parent.id)?.transcript
      const opt = async k => (await tmux(['show-options', '-qv', '-t', PREFIX + parent.id, k])).trim()
      const forkOf = await opt('@oneterm_fork_of'), forkAt = await opt('@oneterm_fork_at')
      const ownId = conversationIdFromTranscript(own)
      const ownConv = ownId ? await readConversation(own, 0) : null
      if (ownConv) { resume = ownId; cwd = ownConv.cwd; source = own }
      else if (forkOf) {
        const srcId = conversationIdFromTranscript(forkOf)
        const srcConv = srcId ? await readConversation(forkOf, 0) : null
        if (srcConv && forkAt && (await lastMessageUuid(forkOf)) === forkAt) {
          resume = srcId; cwd = srcConv.cwd; source = forkOf
        } else if (srcConv) return json(res, { error: 'branch_not_started' }, 409)
      }
      if (!resume) return json(res, { error: 'no_conversation' }, 409)
    }
    if (!(await isDir(cwd))) return json(res, { error: 'no_such_directory', cwd }, 400)
    // A branch stays on its parent's account.
    if (parent.account && !knownAccount(parent.account)) return json(res, { error: 'no_such_account' }, 400)

    /* Where the source ends, read BEFORE the fork starts. If it grows in the
       moment between here and claude reading it, the fallback above sees a
       mismatch and refuses — it can err toward a refusal, never toward the
       wrong conversation. */
    const forkPoint = source ? await lastMessageUuid(source) : null
    const id = 's' + Date.now().toString(36)
    // One layoutWrite for the whole birth, so no poll sees the branch on top of
    // the rail, or in Main, before it is under its parent in the parent's folder.
    await layoutWrite(async () => {
      /* Read again, under the lock: everything above took a while (transcripts), and
         the parent may have been filed into another folder or regrouped since. */
      const list = await listSessions()
      const reg = folderStore.get(), here = list.find(s => s.id === parent.id) ?? parent
      const folder = folderOf(here, reg)
      await createSession({ id, cmd: parent.cmd, cwd,
        cols: Number(q.get('cols')), rows: Number(q.get('rows')),
        skip: parent.skip, resume, fork: true,
        // a branch of a DeepSeek chat continues on DeepSeek, not on the subscription
        provider: parent.provider, account: parent.account ?? undefined,
        // …and in the parent's folder
        folder,
        label: branchLabel(parent.label, list.map(s => s.label)) })
      // What it was forked from, and where, for the day someone branches it
      // before typing.
      if (source) await tmux(['set-option', '-t', PREFIX + id, '@oneterm_fork_of', source])
      if (forkPoint) await tmux(['set-option', '-t', PREFIX + id, '@oneterm_fork_at', forkPoint])
      // createSession put it on top; a branch belongs under the tab it came from.
      await writeOrder(orderAfter(list.map(s => s.id), parent.id, id))
      /* …and in its group: the parent's, or a new one they share. Placed
         directly under the parent, so the group stays one contiguous run.
         Judged among the parent's FOLDER's tabs only: a group is a run in
         that folder's list, and a tab of another folder sitting between two
         members in the whole list would otherwise make the parent look like a
         run of one and pull it out of its group. */
      const { group, parentNeedsIt } = branchGroup(here, list.filter(s => folderOf(s, reg) === folder))
      await tmux(['set-option', '-t', PREFIX + id, '@oneterm_group', group])
      if (parentNeedsIt) await tmux(['set-option', '-t', PREFIX + parent.id, '@oneterm_group', group])
    })
    console.log(`[branch] ${parent.id} -> ${id}` + (resume ? ` (fork of ${resume})` : ' (shell)'))
    return json(res, { id })
  }

  /* groups.mjs lives at the root beside branch.mjs, not in public/: the host
     imports it too, and one file is the point — the drag and the tests run
     the same rules. Served as JavaScript or the browser refuses the module. */
  const file = VENDOR[p] ? join(ROOT, 'node_modules', VENDOR[p])
             : p === '/groups.mjs' ? join(ROOT, 'groups.mjs')
             : p === '/folders.mjs' ? join(ROOT, 'folders.mjs')
             : p === '/now.mjs' ? join(ROOT, 'now.mjs')
             : join(ROOT, 'public', (p === '/' ? 'index.html' : p).replace(/^\/+/, ''))
  try {
    const body = await readFile(file)
    const ext = file.slice(file.lastIndexOf('.'))
    // The app shell must never be cached: without this Chrome kept serving a
    // stale index.html, so fixes appeared not to land at all. Vendor files are
    // versioned by package and can cache.
    const headers = { 'content-type': TYPES[ext] ?? 'text/plain' }
    if (!p.startsWith('/vendor/')) headers['cache-control'] = 'no-store, must-revalidate'
    res.writeHead(200, headers)
    res.end(body)
  } catch { res.writeHead(404).end('not found') }
}

/* ── websocket: a thin pipe between one browser pane and one tmux session ─── */

const wss = new WebSocketServer({ server, path: '/pty' })

wss.on('connection', async (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams
  const id = q.get('id')
  const cols = Number(q.get('cols')) || 120
  const rows = Number(q.get('rows')) || 32
  if (!id) { ws.close(); return }

  const name = PREFIX + id

  /* Register the message listener BEFORE the awaits below. `ws` does not hold
   * messages for a listener that is not attached yet, and there is a `tmux ls`
   * spawn AND a pty spawn between the socket opening and where this used to
   * live — so everything the client sent on open went on the floor: the first
   * resize, and the reconnect flush of keystrokes typed while the socket was
   * down. Queue here, drain once the pty exists. */
  let term = null
  const early = []
  const apply = m => {
    if (m.t === 'in') term.write(m.d)
    else if (m.t === 'resize') {
      try { term.resize(Math.max(2, m.cols|0), Math.max(1, m.rows|0)) } catch {}
      settle(name)               // a resize reflows the pane; that is not work
    }
  }
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()) } catch { return }
    if (!term){ if (early.length < 200) early.push(m); return }
    apply(m)
  })

  /* The close handler has to be registered BEFORE the awaits too, and for the
   * same reason the message listener does: `close` fires exactly once, and if
   * nothing is listening when it does, the pty is never killed. It used to be
   * registered after the spawn, which left a window — `tmux ls` plus a pty
   * spawn wide — where a socket that opened and closed leaked a tmux client
   * that lived forever. Reproduced: 5 open-then-close connections left 5
   * orphaned `tmux attach-session` processes, and one was found orphaned in
   * the wild after 7 minutes. Ordinary use hits this, because connect() closes
   * the previous socket on every session switch and every reconnect.
   * Two orphan costs beyond the process itself: the session reads attached
   * forever, and `window-size latest` lets a stale 80x24 client dictate the
   * live pane size. */
  let closed = false
  ws.on('close', () => {
    closed = true
    try { term?.kill() } catch {}
    console.log(`[detach] ${name}`)
  })

  const sessions = await listSessions()
  if (!sessions.some(s => s.id === id)) {
    // 4404 = this session does not exist. A plain close is indistinguishable
    // from a dropped connection, so the client retried a dead session forever.
    ws.send(`\r\n\x1b[31m[session ${id} is gone]\x1b[0m\r\n`)
    ws.close(4404, 'session_gone'); return
  }

  // NEVER attach with -d. It force-detaches every other client, so two open
  // viewers (a second tab, a second person) knock each other off in turn and
  // each auto-reconnects — an infinite reattach war that reads as the whole
  // screen strobing. Without -d they simply mirror, and `window-size latest`
  // (set at creation) means the most recent client decides the pane size.
  // node-pty is pinned to 1.2.0-beta.15, NOT the ^1.x that npm calls latest.
  // 1.1.0's macOS spawn path opens throwaway ptys to burn low fd numbers and
  // then cleans up with `for (; count > 0; count--)` — count is 0 in the normal
  // case, so the loop never runs and low_fds[0], a live /dev/ptmx, leaks on
  // every spawn. We spawn one here per attach, i.e. per reconnect and per
  // session switch, so the host ate a pty device roughly 110 times a day
  // against the system-wide kern.tty.ptmx_max of 511. Measured: 4 days uptime,
  // 488 live ptmx fds held, and then nothing on the Mac could open a pty —
  // this attach failed with node-pty's misleading "posix_spawnp failed." (every
  // early return in pty_posix_spawn leaves err at its -1 init, so the throw is
  // always that string; the call that actually failed was posix_openpt), and
  // Terminal.app, an unrelated app, failed at the same moment with the honest
  // "forkpty: Device not configured". The beta closes low_fds[0..count].
  // Do not relax this to ^1.1.0.
  try {
    term = pty.spawn(TMUX, ['-u', 'attach-session', '-t', name], {
      name: 'xterm-256color', cols, rows, cwd: HOME,
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor',
             LANG: LOCALE, LC_ALL: LOCALE,
             // 15;0 = light bg, 0;15 = dark bg. Apps that respect COLORFGBG
             // pick a readable palette themselves rather than being overridden.
             COLORFGBG: q.get('light') === '1' ? '0;15' : '15;0',
             ONETERM: '1', ONETERM_SESSION: id },
    })
  } catch (e) {
    ws.send(`\r\n\x1b[31m[attach failed: ${e.message}]\x1b[0m\r\n`); ws.close(); return
  }
  settle(name)
  console.log(`[attach] ${name} ${cols}x${rows}`)

  // Anything that arrived while tmux was spawning, in the order it was sent.
  if (early.length) console.log(`[attach] ${name} draining ${early.length} early msg`)
  for (const m of early) apply(m)
  early.length = 0

  // The other half of the race: the socket closed while we were spawning, so
  // the handler above ran with term still null and had nothing to kill. Logged
  // explicitly, because otherwise this reads as a [detach] that arrives BEFORE
  // its own [attach] and looks like the log is lying.
  if (closed) {
    try { term.kill() } catch {}
    console.log(`[attach] ${name} aborted before spawn — pty killed`)
    return
  }

  term.onData(d => { if (ws.readyState === 1) ws.send(d) })
  term.onExit(() => { if (ws.readyState === 1) ws.close() })

  // Detaching the PTY client leaves tmux — and everything in it — running.
  // (The close handler is registered above, before the awaits.)
})

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // Someone is already serving this port — almost always another copy of us.
    // Exiting 0 is correct and, with KeepAlive{SuccessfulExit:false}, launchd
    // leaves it alone instead of crash-looping on a stack trace.
    console.log(`port ${PORT} already in use — assuming another oneterm host; exiting quietly`)
    process.exit(0)
  }
  console.error('fatal:', e)
  process.exit(1)
})
process.on('SIGTERM', () => process.exit(0))
process.on('uncaughtException', (e) => {
  console.error('[uncaught]', e?.stack ?? e)
  process.exit(1)          // launchd restarts us; tmux kept the work
})
process.on('unhandledRejection', (e) => {
  console.error('[unhandled rejection]', e?.stack ?? e)
  process.exit(1)
})

/* Belt and braces for the locale hole above: stamp the tmux SERVER too, so
 * anything created outside createSession — a new window, a pane split, a
 * session made by hand — is born UTF-8 as well. Sessions already running keep
 * the environment their processes started with; those have to be recreated. */
async function stampServerDefaults() {
  /* Only stamp a server that already exists. set-environment would START one,
     and this host boots at login for a user who may never open oneterm — so
     the locale fix would have quietly added an always-on tmux process. Nothing
     is lost by skipping: createSession stamps LANG/LC_ALL on the session
     itself, which is the authoritative path. */
  if (!(await tmux(['list-sessions'])).trim()) return
  await tmux(['set-environment', '-g', 'LANG', LOCALE])
  await tmux(['set-environment', '-g', 'LC_ALL', LOCALE])
  // Server-scoped, so the sessions that already exist get it too. External,
  // not on — see createSession: 'on' lets any program write your clipboard.
  await tmux(['set-option', '-s', 'set-clipboard', 'external'])
}

await folderStore.load()
await nowStore.load()
await snapStore.load()
server.listen(PORT, '127.0.0.1', async () => {
  await stampServerDefaults()
  await loadHookState()
  scheduleSnapshot(300)
  console.log(`oneterm → http://localhost:${PORT}  (tmux: ${TMUX}, locale: ${LOCALE})`)
})
