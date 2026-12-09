#!/usr/bin/env node
// Local, read-only dashboard of running Claude Code sessions, their workflows and agents.
// No dependencies. Reads ~/.claude and serves http://127.0.0.1:4317
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || 4317);
// DEMO=1 serves made-up sessions from demo/fixture.js and reads nothing from ~/.claude
const DEMO = process.env.DEMO === '1';
const fixture = DEMO ? require('./demo/fixture') : null;
const CLAUDE = path.join(os.homedir(), '.claude');
const SESSIONS = path.join(CLAUDE, 'sessions');
const PROJECTS = path.join(CLAUDE, 'projects');
const STALE_MS = 15 * 60 * 1000; // agent with no transcript write for 15 min and no result = stale

// ---------- small fs helpers ----------
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
const stat = (p) => { try { return fs.statSync(p); } catch { return null; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const ls = (p) => { try { return fs.readdirSync(p); } catch { return []; } };

function readRange(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}

function parseLines(text, dropFirst) {
  const lines = text.split('\n');
  if (dropFirst) lines.shift();
  const out = [];
  for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}

// Last JSONL entries of a file. Grows the window if long lines hide everything.
const tailCache = new Map();
function tail(file, want = 'assistant') {
  const s = stat(file);
  if (!s) return [];
  const key = file + ':' + want;
  const c = tailCache.get(key);
  if (c && c.mtime === s.mtimeMs && c.size === s.size) return c.entries;
  let entries = [];
  for (const win of [128 * 1024, 1024 * 1024, 6 * 1024 * 1024]) {
    const start = Math.max(0, s.size - win);
    entries = parseLines(readRange(file, start, s.size - start), start > 0);
    if (entries.some((e) => e.type === want) || start === 0) break;
  }
  tailCache.set(key, { mtime: s.mtimeMs, size: s.size, entries });
  return entries;
}

const headCache = new Map();
function firstPrompt(file) {
  const s = stat(file);
  if (!s) return '';
  if (headCache.has(file)) return headCache.get(file);
  const entries = parseLines(readRange(file, 0, Math.min(s.size, 512 * 1024)), false);
  let text = '';
  for (const e of entries) {
    if (e.type !== 'user' || e.isMeta) continue;
    const t = contentText(e.message && e.message.content);
    if (t && !t.startsWith('<')) { text = t; break; }
  }
  if (text.startsWith('[Workflow harness')) text = text.replace(/^\[Workflow harness[^\n]*(\n(?!\n)[^\n]*)*\n+/, '');
  text = text.slice(0, 4000);
  headCache.set(file, text);
  return text;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

// ---------- transcript -> readable events ----------
function toolDetail(name, input = {}) {
  const pick = input.description || input.command || input.file_path || input.pattern ||
    input.url || input.query || input.skill || input.subagent_type || input.prompt || '';
  let d = typeof pick === 'string' ? pick : JSON.stringify(pick);
  if (name === 'Agent' || name === 'Task') d = `${input.subagent_type || 'agent'}: ${input.description || ''}`;
  if (name === 'Workflow') d = input.name || (input.script || '').match(/name:\s*['"]([^'"]+)/)?.[1] || 'workflow script';
  if (!d) d = JSON.stringify(input);
  return d.replace(/\s+/g, ' ').slice(0, 300);
}

function toEvents(entries) {
  const ev = [];
  for (const e of entries) {
    const t = e.timestamp;
    const content = e.message && e.message.content;
    if (e.type === 'assistant' && Array.isArray(content)) {
      for (const c of content) {
        if (c.type === 'tool_use') ev.push({ t, kind: 'tool', name: c.name, detail: toolDetail(c.name, c.input) });
        else if (c.type === 'text' && c.text.trim()) ev.push({ t, kind: 'text', detail: c.text.trim().slice(0, 1500) });
      }
    } else if (e.type === 'user') {
      if (Array.isArray(content)) {
        for (const c of content) {
          if (c.type === 'tool_result') {
            const txt = typeof c.content === 'string' ? c.content : contentText(c.content);
            ev.push({ t, kind: c.is_error ? 'error' : 'result', detail: (txt || '').replace(/\s+/g, ' ').slice(0, 300) });
          } else if (c.type === 'text' && !e.isMeta && !c.text.startsWith('<')) {
            ev.push({ t, kind: 'user', detail: c.text.slice(0, 1500) });
          }
        }
      } else if (typeof content === 'string' && !e.isMeta && !content.startsWith('<')) {
        ev.push({ t, kind: 'user', detail: content.slice(0, 1500) });
      }
    }
  }
  return ev;
}

// What is this transcript doing right now: last tool call or last text.
function nowDoing(file) {
  const ev = toEvents(tail(file));
  for (let i = ev.length - 1; i >= 0; i--) {
    if (ev[i].kind === 'tool' || ev[i].kind === 'text') return ev[i];
  }
  return null;
}

// The last tool call that has no result yet: Claude is waiting on you for it
// (a question, a plan to approve, or a permission prompt). Also the text Claude wrote just before.
function pendingAsk(file) {
  const ents = tail(file);
  const done = new Set();
  for (let i = ents.length - 1; i >= 0; i--) {
    const e = ents[i];
    const content = (e.message && e.message.content) || [];
    if (e.type === 'user' && Array.isArray(content)) for (const c of content) if (c.type === 'tool_result') done.add(c.tool_use_id);
    if (e.type === 'user' && !e.isMeta && !e.toolUseResult && (typeof content === 'string' || content.some((c) => c.type === 'text'))) return null; // you already replied
    if (e.type !== 'assistant' || !Array.isArray(content)) continue;
    const uses = content.filter((c) => c.type === 'tool_use');
    if (!uses.length) continue;
    const open = uses.find((c) => !done.has(c.id));
    if (!open) return null;
    let context = '';
    for (let j = i; j >= 0 && j > i - 8 && !context; j--) {
      const m = ents[j].type === 'assistant' && ents[j].message && ents[j].message.content;
      if (Array.isArray(m)) context = contentText(m).trim();
    }
    const inp = open.input || {};
    const out = { tool: open.name, t: e.timestamp, context: context.slice(-1500) };
    if (open.name === 'AskUserQuestion') {
      out.questions = (inp.questions || []).map((q) => ({ header: q.header || '', question: q.question || '', multiSelect: !!q.multiSelect,
        options: (q.options || []).map((o) => ({ label: o.label || '', description: o.description || '' })) }));
    } else if (open.name === 'ExitPlanMode') out.plan = String(inp.plan || '').slice(0, 4000);
    else out.detail = toolDetail(open.name, inp);
    return out;
  }
  return null;
}

// Which model and effort the transcript's latest assistant turn used.
function modelOf(file, fallback) {
  const ents = tail(file);
  for (let i = ents.length - 1; i >= 0; i--) {
    const e = ents[i];
    if (e.type !== 'assistant') continue;
    const m = (e.message && e.message.model) || e.requestedModel;
    if (m && m !== '<synthetic>') return { model: m, effort: e.effort || e.perTurnEffort || null };
  }
  return { model: fallback || null, effort: null };
}

// ---------- projects dir lookup ----------
const dirCache = new Map();
function sessionDir(cwd, sessionId) {
  if (dirCache.has(sessionId)) return dirCache.get(sessionId);
  let base = path.join(PROJECTS, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  if (!exists(path.join(base, sessionId + '.jsonl'))) {
    base = null;
    for (const d of ls(PROJECTS)) {
      if (exists(path.join(PROJECTS, d, sessionId + '.jsonl'))) { base = path.join(PROJECTS, d); break; }
    }
  }
  const r = base ? path.join(base, sessionId) : null;
  if (r) dirCache.set(sessionId, r);
  return r;
}

const rel = (p) => path.relative(PROJECTS, p);

// ---------- agents ----------
function agentInfo(file, meta, status) {
  const s = stat(file);
  const updated = s ? s.mtimeMs : 0;
  if (status === 'running' && Date.now() - updated > STALE_MS) status = 'stale';
  return {
    id: path.basename(file, '.jsonl').replace(/^agent-/, ''),
    file: rel(file),
    type: meta.agentType || 'agent',
    description: meta.description || '',
    phase: meta.workflowPhase || null,
    ...modelOf(file, meta.pickedEffortModel),
    background: meta.requestShape === 'background',
    status,
    updated,
    now: status === 'running' || status === 'stale' ? nowDoing(file) : null,
  };
}

function plainAgents(dir) {
  const sub = path.join(dir, 'subagents');
  const wfIds = new Set();
  for (const run of ls(path.join(sub, 'workflows'))) {
    for (const f of ls(path.join(sub, 'workflows', run))) if (f.endsWith('.jsonl')) wfIds.add(f);
  }
  const out = [];
  for (const f of ls(sub)) {
    if (!f.endsWith('.jsonl') || wfIds.has(f)) continue; // workflow agents are listed under their workflow
    const file = path.join(sub, f);
    const meta = readJson(file.replace(/\.jsonl$/, '.meta.json'));
    if (!meta || meta.workflowPhase) continue;
    out.push(agentInfo(file, meta, meta.finished ? 'done' : 'running'));
  }
  return out.sort((a, b) => b.updated - a.updated);
}

function scriptMeta(dir, runId) {
  const sdir = path.join(dir, 'workflows', 'scripts');
  const f = ls(sdir).find((x) => x.includes(runId));
  if (!f) return {};
  const src = readRange(path.join(sdir, f), 0, 8000);
  const name = src.match(/name:\s*['"]([^'"]+)/)?.[1];
  const description = src.match(/description:\s*['"]([^'"]+)/)?.[1];
  const phasesBlock = src.match(/phases:\s*\[([\s\S]*?)\]/)?.[1] || '';
  const phases = [...phasesBlock.matchAll(/title:\s*['"]([^'"]+)/g)].map((m) => m[1]);
  return { name, description, phases };
}

function workflows(dir, sessionAlive) {
  const wroot = path.join(dir, 'subagents', 'workflows');
  const out = [];
  for (const runId of ls(wroot)) {
    const wdir = path.join(wroot, runId);
    const finalFile = path.join(dir, 'workflows', runId + '.json');
    let final = readJson(finalFile);
    // A resumed run keeps its run id: the old result file stays on disk while the journal keeps growing.
    // If the journal was written after the result file, the result is from an earlier attempt.
    const jst = stat(path.join(wdir, 'journal.jsonl')), fst = final && stat(finalFile);
    let earlier = null;
    if (final && jst && fst && jst.mtimeMs > fst.mtimeMs + 2000) {
      earlier = { status: final.status, error: final.error ? String(final.error).split('\n')[0].slice(0, 300) : null, at: fst.mtimeMs };
      final = { workflowName: final.workflowName, phases: final.phases, args: final.args, summary: final.summary, startTime: final.startTime };
      final.stale = true;
    }
    const sm = scriptMeta(dir, runId);
    const journal = exists(path.join(wdir, 'journal.jsonl'))
      ? parseLines(fs.readFileSync(path.join(wdir, 'journal.jsonl'), 'utf8'), false) : [];
    const state = new Map(); // agentId -> {status,label,phase,error}
    const byKey = new Map(); // journal key -> latest agentId (a retry or resume reuses the key)
    for (const j of journal) {
      if (!j.agentId) continue;
      const cur = state.get(j.agentId) || {};
      if (j.type === 'started') {
        const prev = byKey.get(j.key);
        if (prev && prev !== j.agentId && state.get(prev)?.status === 'running') state.get(prev).status = 'replaced';
        if (j.key) byKey.set(j.key, j.agentId);
        state.set(j.agentId, { ...cur, status: 'running', label: j.label, phase: j.phase });
      }
      if (j.type === 'result') state.set(j.agentId, { ...cur, status: 'done' });
      if (j.type === 'failed') state.set(j.agentId, { ...cur, status: 'failed', error: String(j.error || j.message || j.reason || '').slice(0, 300) });
    }
    const agents = [];
    for (const [agentId, st] of state) {
      const file = path.join(wdir, `agent-${agentId}.jsonl`);
      const meta = readJson(path.join(wdir, `agent-${agentId}.meta.json`)) || {};
      let status = st.status;
      // started in an earlier attempt of a resumed run and never finished there: that attempt is over
      if (status === 'running' && earlier && (stat(file)?.mtimeMs || 0) < earlier.at) status = 'replaced';
      if (status === 'running' && ((final && !final.stale) || !sessionAlive)) status = final && !final.stale ? 'done' : 'stopped';
      const a = agentInfo(file, { ...meta, description: meta.description || st.label, workflowPhase: st.phase || meta.workflowPhase }, status);
      if (st.error) a.error = st.error;
      agents.push(a);
    }
    const running = agents.some((a) => a.status === 'running');
    let status = final && !final.stale ? final.status : running ? 'running' : sessionAlive ? 'waiting' : 'stopped';
    const jstat = stat(path.join(wdir, 'journal.jsonl'));
    const phases = final?.phases?.map((p) => p.title) || sm.phases || [];
    out.push({
      runId,
      name: final?.workflowName || sm.name || runId,
      description: final?.summary || sm.description || '',
      status,
      phases,
      args: final?.args || null,
      logs: final?.logs || [],
      durationMs: final?.durationMs || null,
      totalTokens: final?.totalTokens || null,
      startTime: final?.startTime || (jstat ? jstat.birthtimeMs : null),
      updated: jstat ? jstat.mtimeMs : 0,
      agents,
      earlier,
    });
  }
  return out.sort((a, b) => b.updated - a.updated);
}

// ---------- goals (/goal) ----------
// /goal <condition> writes a goal_status entry with sentinel:true and turns on a session Stop hook.
// Each time Claude tries to end its turn, a checker judges the condition and writes goal_status {met, reason}.
// met:true clears the goal. "/goal clear" clears it early. "/goal" alone only shows the current goal.
const goalScans = new Map(); // file -> { offset, rest, events, lastText }
const CLEAR_WORDS = new Set(['clear', 'off', 'stop', 'reset', 'none', 'cancel', 'remove']);

function scanGoals(file) {
  const s = stat(file);
  if (!s) return [];
  let g = goalScans.get(file);
  if (!g || s.size < g.offset) g = { offset: 0, rest: '', events: [], lastText: '', bg: new Map() };
  const CHUNK = 8 * 1024 * 1024;
  while (g.offset < s.size) {
    const len = Math.min(CHUNK, s.size - g.offset);
    const text = g.rest + readRange(file, g.offset, len);
    g.offset += len;
    const lines = text.split('\n');
    g.rest = lines.pop();
    for (const line of lines) goalLine(g, line);
  }
  goalScans.set(file, g);
  return g.events;
}

// Background work (Bash/Agent with run_in_background, Workflow) stays "running" until a
// <task-notification> names its tool-use id. The goal check is put off while any of it runs.
const BG_MAX_MS = 90 * 60 * 1000; // safety net for tasks whose notification never arrived

function bgRunning(g, atMs, notBefore = 0) {
  const out = [];
  for (const [id, b] of g.bg) {
    if (atMs - b.since > BG_MAX_MS || b.since < notBefore) continue;
    out.push(b.label);
  }
  return out;
}

function goalLine(g, line) {
  if (line.includes('<task-notification>') && !line.includes('"tool_result"')) {
    for (const m of line.matchAll(/<tool-use-id>([^<]+)<\/tool-use-id>/g)) g.bg.delete(m[1]);
  }
  // Link the task id from "running in background with ID: x" / "Task ID: x" to the tool call, so TaskStop can end it.
  if (g.bg.size && line.includes('"tool_result"') && /background/.test(line)) {
    let e; try { e = JSON.parse(line); } catch { e = null; }
    const content = e && e.message && e.message.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== 'tool_result' || !g.bg.has(c.tool_use_id)) continue;
        const txt = typeof c.content === 'string' ? c.content : contentText(c.content);
        const m = (txt || '').match(/(?:with ID|Task ID|agentId)[:\s]+([A-Za-z0-9_-]+)/);
        if (m) { g.taskIds = g.taskIds || new Map(); g.taskIds.set(m[1], c.tool_use_id); }
        if (c.is_error) g.bg.delete(c.tool_use_id); // never started
      }
    }
    return;
  }
  // TaskStop kills a background task and no notification follows.
  if (line.includes('"name":"TaskStop"') && line.includes('"type":"assistant"')) {
    for (const m of line.matchAll(/"task_id":"([^"]+)"/g)) {
      const toolId = g.taskIds && g.taskIds.get(m[1]);
      if (toolId) g.bg.delete(toolId);
    }
  }
  const isAssistantText = line.includes('"type":"assistant"') && line.includes('"type":"text"');
  const isBgStart = line.includes('"type":"assistant"') && (line.includes('"run_in_background":true') || line.includes('"name":"Workflow"'));
  const isStop = line.includes('"stop_hook_summary"');
  const isPr = line.includes('"type":"pr-link"');
  if (!isAssistantText && !isBgStart && !isStop && !isPr && !line.includes('goal')) return;
  let e; try { e = JSON.parse(line); } catch { return; }
  const t = e.timestamp;
  if (e.type === 'pr-link') {
    if (e.prNumber && e.prRepository) g.events.push({ t, kind: 'pr', repo: e.prRepository, number: e.prNumber, url: e.prUrl });
    return;
  }
  if (e.subtype === 'stop_hook_summary') {
    // One per turn end. When the goal checker runs, its hook command is the goal condition text.
    g.events.push({ t, kind: 'stop', hooks: (e.hookInfos || []).map((h) => h.command || ''), errors: e.hookErrors || [],
      background: bgRunning(g, Date.parse(t)) });
    return;
  }
  if (e.type === 'assistant') {
    const content = (e.message && e.message.content) || [];
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== 'tool_use') continue;
        const inp = c.input || {};
        if (inp.run_in_background || c.name === 'Workflow') {
          const what = c.name === 'Workflow' ? `workflow ${inp.name || (inp.script || '').match(/name:\s*['"]([^'"]+)/)?.[1] || ''}`
            : inp.description || String(inp.command || inp.prompt || '').slice(0, 80);
          g.bg.set(c.id, { label: `${c.name}: ${what}`.trim(), since: Date.parse(t) });
        }
      }
    }
    const txt = contentText(content).trim();
    if (txt) g.lastText = txt.slice(0, 1200);
    return;
  }
  const a = e.attachment;
  if (e.type === 'attachment' && a && a.type === 'goal_status') {
    if (a.sentinel) g.events.push({ t, kind: 'set', condition: a.condition });
    else g.events.push({ t, kind: 'check', condition: a.condition, met: !!a.met, reason: a.reason || '', judged: g.lastText });
    return;
  }
  if (e.commandRun && e.commandRun.command === 'goal') {
    const out = String(contentText(e.message && e.message.content) || e.content || '')
      .replace(/<\/?local-command-std(out|err)>/g, '').trim();
    const args = (e.commandRun.args || '').trim();
    if (!args) g.events.push({ t, kind: 'query', output: out.slice(0, 400) });
    else if (CLEAR_WORDS.has(args.toLowerCase())) g.events.push({ t, kind: 'clear', output: out.slice(0, 400) });
    return;
  }
  if (e.type === 'user' && typeof (e.message && e.message.content) === 'string') {
    const m = e.message.content.match(/<command-name>\/goal<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/);
    if (m && CLEAR_WORDS.has(m[1].trim().toLowerCase())) g.events.push({ t, kind: 'clear', output: '' });
  }
}

// Turn the event list into goals with a status and a history of checks.
function goalsFor(file, sessionAlive, procStartMs = 0) {
  const events = scanGoals(file);
  const goals = [];
  let cur = null;
  let lastPr = null;
  const close = (status, t) => { if (cur && cur.status === 'active') { cur.status = status; cur.endedAt = t; } };
  for (const ev of events) {
    if (ev.kind === 'pr') {
      lastPr = { repo: ev.repo, number: ev.number, url: ev.url };
      // PRs the session touched while this goal was active are the ones the goal is about
      if (cur && cur.status === 'active' && !cur.prs.some((p) => p.repo === ev.repo && p.number === ev.number)) cur.prs.push(lastPr);
    } else if (ev.kind === 'set') {
      close('replaced', ev.t);
      cur = { condition: ev.condition, setAt: ev.t, status: 'active', checks: [], turns: [], endedAt: null, prs: lastPr ? [lastPr] : [] };
      goals.push(cur);
    } else if (ev.kind === 'check' && cur) {
      cur.checks.push({ t: ev.t, met: ev.met, reason: ev.reason, judged: ev.judged });
      cur.awaitStop = true; // the stop_hook_summary right after belongs to this check, even if it met the goal
      if (ev.met) close('met', ev.t);
    } else if (ev.kind === 'stop' && cur && (cur.status === 'active' || cur.awaitStop)) {
      cur.awaitStop = false;
      const checked = ev.hooks.some((h) => h === cur.condition || h.includes(cur.condition));
      const check = checked ? cur.checks[cur.checks.length - 1] : null;
      cur.turns.push({ t: ev.t, checked, deferred: !checked && ev.background.length > 0, background: ev.background,
        met: check ? check.met : null, reason: check ? check.reason : '', judged: check ? check.judged : '', hooks: ev.hooks, errors: ev.errors });
    } else if (ev.kind === 'clear') {
      if (cur) close('cleared', ev.t);
    }
  }
  if (cur && cur.status === 'active' && !sessionAlive) cur.status = 'session closed';
  for (const goal of goals) {
    delete goal.awaitStop;
    goal.turnEnds = goal.turns.length;
    goal.checkedTurns = goal.turns.filter((x) => x.checked).length;
    // trailing turn ends where the checker did not run
    let skipped = 0;
    for (let i = goal.turns.length - 1; i >= 0 && !goal.turns[i].checked; i--) skipped++;
    goal.skippedSinceLastCheck = skipped;
    goal.deferredTurns = goal.turns.filter((x) => x.deferred).length;
    goal.unexplainedSkips = goal.turns.filter((x) => !x.checked && !x.deferred).length;
    goal.lastCheck = goal.checks[goal.checks.length - 1] || null;
    // background work running right now (only meaningful for the active goal of a live session)
    // a process restart kills background tasks without a notification, so ignore ones started before it
    goal.waitingOn = goal.status === 'active' ? bgRunning(goalScans.get(file), Date.now(), procStartMs) : [];
  }
  return goals.reverse();
}

// The name the Claude Code session list shows: a title you set by hand, else the newest
// "ai-title" line in the transcript. Reads each transcript once, then only the new bytes.
const titleScans = new Map(); // file -> { offset, rest, ai, custom }
function transcriptTitle(file) {
  const s = stat(file);
  if (!s) return {};
  let t = titleScans.get(file);
  if (!t || s.size < t.offset) t = { offset: 0, rest: '', ai: null, custom: null };
  const CHUNK = 8 * 1024 * 1024;
  while (t.offset < s.size) {
    const len = Math.min(CHUNK, s.size - t.offset);
    const lines = (t.rest + readRange(file, t.offset, len)).split('\n');
    t.offset += len;
    t.rest = lines.pop();
    for (const line of lines) {
      if (!line.includes('-title"')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'ai-title' && e.aiTitle) t.ai = e.aiTitle;
      else if (e.type === 'custom-title' && e.customTitle) t.custom = e.customTitle;
    }
  }
  titleScans.set(file, t);
  return t;
}

function sessionTitle(dir, fallback) {
  const t = dir ? transcriptTitle(dir + '.jsonl') : {};
  return (dir && readJson(path.join(dir, 'custom-title.json'))?.customTitle) || t.custom || t.ai || fallback;
}

// All goals from transcripts written in the last N days, live sessions or not.
function allGoals(days, liveIds) {
  const since = Date.now() - days * 86400000;
  const out = [];
  for (const proj of ls(PROJECTS)) {
    const pdir = path.join(PROJECTS, proj);
    for (const f of ls(pdir)) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(pdir, f);
      const s = stat(file);
      if (!s || s.mtimeMs < since) continue;
      const sessionId = f.slice(0, -6);
      const live = liveIds.get(sessionId);
      const alive = !!live;
      const goals = goalsFor(file, alive, live ? live.startedAt : 0);
      if (!goals.length) continue;
      out.push({
        sessionId, alive, file: rel(file), updated: s.mtimeMs,
        title: sessionTitle(path.join(pdir, sessionId), live ? live.title : sessionId.slice(0, 8)),
        project: proj.replace(/^-Users-[^-]+-/, '~/').replace(/-/g, '/'),
        goals,
      });
    }
  }
  return out.sort((a, b) => b.updated - a.updated);
}

// ---------- sessions ----------
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// ---------- PRs a session opened ----------
// Main transcript: Claude Code writes "pr-link" entries (collected by the goal scanner).
// Agent transcripts have no pr-link, so find `gh pr create` calls and the PR URL in their result.
const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
const agentPrScans = new Map(); // file -> { offset, rest, open: Map(toolUseId -> t), prs: [] }
function agentPrs(file) {
  const s = stat(file);
  if (!s) return [];
  let g = agentPrScans.get(file);
  if (!g || s.size < g.offset) g = { offset: 0, rest: '', open: new Map(), prs: [] };
  while (g.offset < s.size) {
    const len = Math.min(8 * 1024 * 1024, s.size - g.offset);
    const text = g.rest + readRange(file, g.offset, len);
    g.offset += len;
    const lines = text.split('\n');
    g.rest = lines.pop();
    for (const line of lines) {
      if (line.includes('gh pr create') && line.includes('"tool_use"')) {
        let e; try { e = JSON.parse(line); } catch { continue; }
        for (const c of (e.message && e.message.content) || []) {
          if (c.type === 'tool_use' && /gh pr create/.test(String(c.input && c.input.command || ''))) g.open.set(c.id, e.timestamp);
        }
      } else if (g.open.size && line.includes('"tool_result"') && line.includes('/pull/')) {
        let e; try { e = JSON.parse(line); } catch { continue; }
        for (const c of (e.message && e.message.content) || []) {
          if (c.type !== 'tool_result' || !g.open.has(c.tool_use_id)) continue;
          const m = contentText(Array.isArray(c.content) ? c.content : [{ type: 'text', text: String(c.content || '') }]).match(PR_URL);
          if (m) g.prs.push({ repo: m[1], number: Number(m[2]), url: m[0], t: g.open.get(c.tool_use_id) });
          g.open.delete(c.tool_use_id);
        }
      }
    }
  }
  agentPrScans.set(file, g);
  return g.prs;
}

const prInfoCache = new Map(); // "repo#n" -> { at, data, busy }
function prInfo(repo, number) {
  const k = `${repo}#${number}`;
  let c = prInfoCache.get(k);
  const fresh = c && c.data && (c.data.state === 'merged' || c.data.state === 'closed' ? true : Date.now() - c.at < 3 * 60 * 1000);
  if (!fresh && !(c && c.busy)) {
    c = { ...(c || {}), busy: true };
    prInfoCache.set(k, c);
    gh(['api', `repos/${repo}/pulls/${number}`, '--jq', '{title, state, draft, merged: (.merged_at != null), author: .user.login}']).then((r) => {
      let data = null;
      if (!r.error) { try { const d = JSON.parse(r.out); data = { title: d.title, state: d.merged ? 'merged' : d.state === 'closed' ? 'closed' : d.draft ? 'draft' : 'open', author: d.author }; } catch {} }
      prInfoCache.set(k, { at: Date.now(), data: data || (c && c.data) || { error: r.error || 'unreadable' }, busy: false });
    });
  }
  return c && c.data;
}

function sessionPrs(transcript, agents) {
  const seen = new Map();
  const add = (p, by) => { const k = `${p.repo}#${p.number}`; if (!seen.has(k)) seen.set(k, { repo: p.repo, number: p.number, url: p.url || `https://github.com/${p.repo}/pull/${p.number}`, t: p.t, by }); };
  for (const ev of (goalScans.get(transcript) || {}).events || []) if (ev.kind === 'pr') add(ev, null);
  for (const a of agents) for (const p of agentPrs(path.join(PROJECTS, a.file))) add(p, { type: a.type, description: a.description, file: a.file });
  return [...seen.values()].sort((a, b) => Date.parse(a.t || 0) - Date.parse(b.t || 0))
    .map((p) => ({ ...p, ...(prInfo(p.repo, p.number) || {}) }));
}

function state() {
  const sessions = [];
  for (const f of ls(SESSIONS)) {
    if (!f.endsWith('.json')) continue;
    const s = readJson(path.join(SESSIONS, f));
    if (!s || !s.sessionId || !alive(s.pid)) continue;
    const dir = sessionDir(s.cwd || '', s.sessionId);
    const transcript = dir ? dir + '.jsonl' : null;
    const title = sessionTitle(dir, s.name || s.sessionId.slice(0, 8));
    const goals = transcript ? goalsFor(transcript, true, s.startedAt || 0) : [];
    // background commands, agents and workflows still running (they end with a <task-notification>)
    const bgScan = transcript && goalScans.get(transcript);
    const background = bgScan ? bgRunning(bgScan, Date.now(), s.startedAt || 0) : [];
    sessions.push({
      pid: s.pid,
      sessionId: s.sessionId,
      title,
      cwd: s.cwd,
      kind: s.kind,
      entrypoint: s.entrypoint,
      status: s.status || 'unknown',
      waitingFor: s.waitingFor || null,
      statusAt: s.statusUpdatedAt || s.updatedAt || 0,
      startedAt: s.startedAt,
      updated: transcript ? stat(transcript)?.mtimeMs || s.updatedAt : s.updatedAt,
      file: transcript ? rel(transcript) : null,
      firstPrompt: transcript ? firstPrompt(transcript).slice(0, 400) : '',
      now: transcript ? nowDoing(transcript) : null,
      ask: transcript && s.status !== 'busy' ? pendingAsk(transcript) : null,
      ...(transcript ? modelOf(transcript) : {}),
      agents: dir ? plainAgents(dir) : [],
      workflows: dir ? workflows(dir, true) : [],
      goals,
      background,
    });
    const last = sessions[sessions.length - 1];
    last.prs = transcript ? sessionPrs(transcript, [...last.agents, ...last.workflows.flatMap((w) => w.agents)]) : [];
  }
  sessions.sort((a, b) => (a.status === 'busy' ? 0 : 1) - (b.status === 'busy' ? 0 : 1) || b.updated - a.updated);
  const liveIds = new Map(sessions.map((s) => [s.sessionId, { title: s.title, startedAt: s.startedAt || 0 }]));
  return { generatedAt: Date.now(), sessions, goalSessions: allGoals(3, liveIds) };
}

function detail(relFile) {
  const file = path.resolve(PROJECTS, relFile || '');
  if (!file.startsWith(PROJECTS + path.sep) || !file.endsWith('.jsonl') || !exists(file)) return null;
  const meta = readJson(file.replace(/\.jsonl$/, '.meta.json'));
  return { file: relFile, meta, prompt: firstPrompt(file), events: toEvents(tail(file)).slice(-80) };
}

// ---------- goal watcher ----------
// Every minute: for each live session with an active goal, read its PRs from GitHub and decide
// "wait" or "ping". A Claude session running the goal-watcher skill sends the pings with SendMessage
// and reports them back with POST /api/watch/sent, so the same state is never pinged twice.
const { execFile } = require('child_process');
const GH = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(exists) || 'gh';
const WATCH_EVERY_MS = 60 * 1000;
const QUIET_MS = 3 * 60 * 1000;       // bots often post reviews a few minutes after checks finish
const PING_GAP_MS = 10 * 60 * 1000;   // never ping one session more often than this
const SENT_FILE = path.join(__dirname, 'watch-sent.json');
let sent = readJson(SENT_FILE) || {}; // sessionId -> { key, at, message }
let watch = { updatedAt: 0, items: [] };

function gh(args) {
  return new Promise((resolve) => {
    execFile(GH, args, { timeout: 30000, maxBuffer: 8 * 1024 * 1024 }, (err, out, errOut) =>
      resolve(err ? { error: String(errOut || err.message).trim().slice(0, 300) } : { out }));
  });
}

const prCache = new Map(); // "repo#n" -> { at, data }
async function prState(repo, number) {
  const k = `${repo}#${number}`;
  const c = prCache.get(k);
  if (c && Date.now() - c.at < WATCH_EVERY_MS - 5000) return c.data;
  const [owner, name] = repo.split('/');
  const q = `query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){
    number title state isDraft url headRefOid
    commits(last:1){nodes{commit{committedDate statusCheckRollup{contexts(first:100){nodes{
      __typename ... on CheckRun{name status conclusion completedAt} ... on StatusContext{context state createdAt}}}}}}}
    reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login} path}}}}
    reviews(last:30){nodes{author{login} submittedAt commit{oid}}}}}}`;
  const r = await gh(['api', 'graphql', '-f', `query=${q}`, '-F', `o=${owner}`, '-F', `n=${name}`, '-F', `p=${number}`]);
  let data;
  if (r.error) data = { error: r.error };
  else {
    try {
      const pr = JSON.parse(r.out).data.repository.pullRequest;
      const commit = pr.commits.nodes[0]?.commit || {};
      const checks = (commit.statusCheckRollup?.contexts?.nodes || []).map((x) => x.__typename === 'CheckRun'
        ? { name: x.name, pending: x.status !== 'COMPLETED', failed: ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(x.conclusion), at: x.completedAt }
        : { name: x.context, pending: ['PENDING', 'EXPECTED'].includes(x.state), failed: ['FAILURE', 'ERROR'].includes(x.state), at: x.createdAt });
      const unresolved = pr.reviewThreads.nodes.filter((t) => !t.isResolved)
        .map((t) => `${t.comments.nodes[0]?.author?.login || '?'}${t.comments.nodes[0]?.path ? ' on ' + t.comments.nodes[0].path : ''}`);
      const headReviews = pr.reviews.nodes.filter((v) => v.commit?.oid === pr.headRefOid);
      const times = [commit.committedDate, ...checks.map((c) => c.at), ...headReviews.map((v) => v.submittedAt)].filter(Boolean).map(Date.parse);
      data = {
        number: pr.number, title: pr.title, url: pr.url, state: pr.state, isDraft: pr.isDraft, head: pr.headRefOid.slice(0, 8),
        checks, pending: checks.filter((c) => c.pending).map((c) => c.name), failed: checks.filter((c) => c.failed).map((c) => c.name),
        unresolved, reviewersOnHead: [...new Set(headReviews.map((v) => v.author?.login))],
        lastActivity: times.length ? Math.max(...times) : 0,
      };
    } catch (e) { data = { error: 'could not read PR: ' + e.message }; }
  }
  prCache.set(k, { at: Date.now(), data });
  return data;
}

const mins = (ms) => `${Math.max(1, Math.round(ms / 60000))} min`;

// Decide what one session needs. Returns { action: 'wait'|'ping'|'none', reason, message?, key? }
function decide(session, goal, prs) {
  const open = prs.filter((p) => !p.error && p.state === 'OPEN');
  const errors = prs.filter((p) => p.error);
  if (session.status === 'busy') return { action: 'wait', reason: 'Session is working right now.' };
  if (!prs.length) return { action: 'none', reason: 'No PR linked to this session yet.' };
  if (!open.length) {
    if (errors.length) return { action: 'none', reason: `Could not read the PR: ${errors[0].error}` };
    const done = prs.map((p) => `#${p.number} is ${p.state.toLowerCase()}`).join(', ');
    return { action: 'ping', kind: 'closed', key: 'closed:' + prs.map((p) => p.number + p.state).join(','), reason: `${done}.`,
      message: `${done}. Nothing is left to wait for on it. Stop any background waits (TaskStop), then tell the user where the goal stands and end your turn so the goal check runs.` };
  }
  // Each open PR is either still moving (checks running, or bots may still post) or settled.
  const quietLeft = (p) => QUIET_MS - (Date.now() - p.lastActivity);
  const moving = open.filter((p) => p.pending.length || quietLeft(p) > 0);
  const settled = open.filter((p) => !moving.includes(p));
  const waitReason = moving.map((p) => p.pending.length
    ? `#${p.number}: ${p.pending.length} check${p.pending.length > 1 ? 's' : ''} still running (${p.pending.slice(0, 3).join(', ')})`
    : `#${p.number}: checks done, waiting ${mins(quietLeft(p))} more in case review bots are still posting`).join('; ');
  // A settled PR with work to do gets a ping now, even if another PR is still moving.
  const failed = settled.filter((p) => p.failed.length);
  const withThreads = settled.filter((p) => p.unresolved.length);
  const needWork = [...new Set([...failed, ...withThreads])];
  if (!needWork.length && moving.length) return { action: 'wait', reason: waitReason };

  const key = (needWork.length ? needWork : open).map((p) => `${p.number}@${p.head}:f${p.failed.join('+')}:u${p.unresolved.length}`).join('|');
  const head = 'Message from the goal watcher (the user asked for these pings). Your background wait is not needed any more:';
  if (needWork.length) {
    const lines = [
      ...failed.map((p) => `- PR #${p.number} (head ${p.head}): failed checks: ${p.failed.join(', ')}.`),
      ...withThreads.map((p) => `- PR #${p.number} (head ${p.head}): ${p.unresolved.length} unresolved review thread${p.unresolved.length > 1 ? 's' : ''} (${p.unresolved.slice(0, 4).join('; ')}).`),
    ];
    const also = moving.length ? `\n(Still running elsewhere, no action needed for it yet: ${waitReason}.)` : '';
    return { action: 'ping', kind: 'work', key, reason: lines.join(' ').replace(/- /g, '') + (moving.length ? ` Also: ${waitReason}.` : ''),
      message: `${head}\n${lines.join('\n')}${also}\nStop the background waits for these PRs with TaskStop, fix these, push, reply on and resolve each thread, then continue toward your goal: "${goal.condition}".` };
  }
  const ok = open.map((p) => `PR #${p.number} (head ${p.head}): all ${p.checks.length} checks passed, 0 unresolved threads${p.reviewersOnHead.length ? `, reviewed on this commit by ${p.reviewersOnHead.join(', ')}` : ''}.`);
  return { action: 'ping', kind: 'ready', key, reason: ok.join(' '),
    message: `${head}\n${ok.map((x) => '- ' + x).join('\n')}\nStop your background waits with TaskStop, confirm with one quick look, and end your turn with no background work running so the goal check for "${goal.condition}" can run.` };
}

async function watchTick() {
  try {
    const st = state();
    const items = [];
    for (const s of st.sessions) {
      const goal = s.goals.find((g) => g.status === 'active');
      if (!goal) continue;
      const prs = await Promise.all(goal.prs.map((p) => prState(p.repo, p.number)));
      const d = decide(s, goal, prs);
      const last = sent[s.sessionId];
      let pending = d.action === 'ping';
      let note = '';
      if (pending && last && last.key === d.key) { pending = false; note = `Already pinged for this state ${mins(Date.now() - last.at)} ago.`; }
      else if (pending && last && Date.now() - last.at < PING_GAP_MS) { pending = false; note = `Pinged ${mins(Date.now() - last.at)} ago; next ping allowed in ${mins(PING_GAP_MS - (Date.now() - last.at))}.`; }
      items.push({
        sessionId: s.sessionId, sessionName: s.title, pid: s.pid, sessionStatus: s.status, goal: goal.condition,
        waitingOn: goal.waitingOn, prs: prs.map((p, i) => p.error ? { number: goal.prs[i].number, error: p.error } : {
          number: p.number, title: p.title, url: p.url, state: p.state, head: p.head, pending: p.pending, failed: p.failed,
          unresolved: p.unresolved.length, checks: p.checks.length, reviewersOnHead: p.reviewersOnHead }),
        action: d.action, kind: d.kind || null, reason: d.reason, message: d.message || null, key: d.key || null,
        pending, note, lastPing: last || null,
      });
    }
    watch = { updatedAt: Date.now(), items };
  } catch (e) {
    watch = { ...watch, error: String(e && e.message || e) };
  }
}
if (!DEMO) { watchTick(); setInterval(watchTick, WATCH_EVERY_MS); }

function markSent(body) {
  const it = watch.items.find((x) => x.sessionId === body.sessionId);
  if (!it || !it.key || (body.key && body.key !== it.key)) return false;
  sent[it.sessionId] = { key: it.key, at: Date.now(), message: it.message, kind: it.kind };
  try { fs.writeFileSync(SENT_FILE, JSON.stringify(sent, null, 2)); } catch {}
  it.pending = false; it.lastPing = sent[it.sessionId]; it.note = 'Pinged just now.';
  return true;
}

// ---------- sound + notification when a goal is met ----------
// When a live session's goal turns "met" and the session is idle (Claude finished its turn),
// play a sound and show a macOS notification once.
const NOTIFY_FILE = path.join(__dirname, 'notified.json');
const SOUND = process.env.GOAL_SOUND || '/System/Library/Sounds/Glass.aiff';
let notified = readJson(NOTIFY_FILE) || null; // goal key -> time notified
const notifyLog = [];
const goalKey = (s, g) => `${s.sessionId}|${g.setAt}`;

function notifyMac(title, text) {
  const q = (x) => String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 220);
  execFile('afplay', [SOUND], () => {});
  execFile('osascript', ['-e', `display notification "${q(text)}" with title "${q(title)}"`], () => {});
}

function goalNotifyTick() {
  try {
    const st = state();
    const first = notified === null; // first run: remember what is already met, do not alert for it
    if (first) notified = {};
    for (const s of st.sessions) {
      for (const g of s.goals) {
        if (g.status !== 'met') continue;
        const k = goalKey(s, g);
        if (notified[k]) continue;
        if (first) { notified[k] = Date.now(); continue; }
        if (s.status === 'busy') continue; // wait until Claude finished its last message
        notified[k] = Date.now();
        notifyLog.unshift({ at: Date.now(), session: s.title, goal: g.condition });
        notifyLog.splice(20);
        notifyMac(`Goal met: ${s.title}`, `“${g.condition}” is done. The session is ready for you.`);
      }
    }
    fs.writeFileSync(NOTIFY_FILE, JSON.stringify(notified, null, 2));
  } catch (e) { /* keep ticking */ }
}
if (!DEMO) { goalNotifyTick(); setInterval(goalNotifyTick, 10 * 1000); }

// ---------- open a session in VS Code ----------
// Brings up (or opens) the VS Code window for the session's folder, then sends the Claude Code
// extension's link that opens that session in its panel: vscode://anthropic.claude-code/open?session=<id>
const CODE_CLI = ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', '/usr/local/bin/code', '/opt/homebrew/bin/code'].find(exists);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sessionCwd(sessionId) {
  for (const f of ls(SESSIONS)) {
    const s = f.endsWith('.json') && readJson(path.join(SESSIONS, f));
    if (s && s.sessionId === sessionId && s.cwd) return s.cwd;
  }
  // closed session: the transcript lines carry the cwd
  for (const d of ls(PROJECTS)) {
    const file = path.join(PROJECTS, d, sessionId + '.jsonl');
    if (!exists(file)) continue;
    for (const e of parseLines(readRange(file, 0, Math.min(stat(file).size, 256 * 1024)), false)) if (e.cwd) return e.cwd;
  }
  return null;
}

// The Claude app gives each Code session its own id (local_...). Its records keep the CLI id next to it.
const APP_SESSIONS = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const appIds = new Map(); // CLI session id -> app session id
function appSessionId(cliId) {
  if (appIds.has(cliId)) return appIds.get(cliId);
  for (const a of ls(APP_SESSIONS)) for (const b of ls(path.join(APP_SESSIONS, a))) {
    for (const f of ls(path.join(APP_SESSIONS, a, b))) {
      if (!/^local_.*\.json$/.test(f)) continue;
      const r = readJson(path.join(APP_SESSIONS, a, b, f));
      if (r && r.cliSessionId && r.sessionId) appIds.set(r.cliSessionId, r.sessionId);
    }
  }
  return appIds.get(cliId) || null;
}

function openInVsCode(sessionId) {
  if (!UUID.test(sessionId || '')) return { ok: false, error: 'bad session id' };
  // a session the Claude desktop app runs opens in the app, not in VS Code
  const live = ls(SESSIONS).map((f) => f.endsWith('.json') && readJson(path.join(SESSIONS, f))).find((x) => x && x.sessionId === sessionId);
  if (live && live.entrypoint === 'claude-desktop') {
    // `open -a` sends the app a "reopen" (like a Dock click), which brings back a minimized window;
    // a deep link alone does not.
    const appId = appSessionId(sessionId);
    execFile('open', ['-a', 'Claude'], () => {
      if (appId) setTimeout(() => execFile('open', [`claude://code/continue?session=${encodeURIComponent(appId)}`], () => {}), 700);
    });
    return { ok: true, app: 'claude', appId };
  }
  const cwd = sessionCwd(sessionId);
  const link = `vscode://anthropic.claude-code/open?session=${sessionId}`;
  const sendLink = () => execFile('open', [link], () => {});
  const VSCODE_APP = '/Applications/Visual Studio Code.app';
  const unhide = (next) => exists(VSCODE_APP) ? execFile('open', ['-a', VSCODE_APP], () => setTimeout(next, 400)) : next();
  if (cwd && CODE_CLI && exists(cwd)) {
    // the window must be in front before the link arrives, or the link goes to the last used window
    unhide(() => execFile(CODE_CLI, [cwd], { timeout: 15000 }, () => setTimeout(sendLink, 1200)));
  } else unhide(sendLink);
  return { ok: true, cwd };
}

// ---------- http ----------
const INDEX = process.env.INDEX_FILE || path.join(__dirname, 'index.html');
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
  try {
    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(INDEX));
    if (DEMO) {
      const f = fixture();
      if (url.pathname === '/api/state') return send(200, 'application/json', JSON.stringify(f.state));
      if (url.pathname.startsWith('/api/watch')) return send(200, 'application/json', JSON.stringify(f.watch));
      if (url.pathname === '/api/detail') return send(200, 'application/json', JSON.stringify(f.detail(url.searchParams.get('file'))));
      if (url.pathname === '/api/notify/log') return send(200, 'application/json', '[]');
      if (url.pathname.startsWith('/api/')) return send(200, 'application/json', '{"ok":true,"demo":true}');
    }
    if (url.pathname === '/api/state') return send(200, 'application/json', JSON.stringify(state()));
    if (url.pathname === '/api/watch' && req.method === 'GET') {
      const only = url.searchParams.get('pending') === '1';
      return send(200, 'application/json', JSON.stringify({ ...watch, items: only ? watch.items.filter((x) => x.pending) : watch.items }));
    }
    if (url.pathname === '/api/notify/test' && req.method === 'POST') {
      notifyMac('Goal met: test', 'This is how a finished goal will sound.');
      return send(200, 'application/json', '{"ok":true}');
    }
    if (url.pathname === '/api/open' && req.method === 'POST') {
      if (req.headers['x-crew'] !== '1') return send(403, 'application/json', '{"ok":false}'); // other sites cannot set this header
      const r = openInVsCode(url.searchParams.get('session'));
      return send(r.ok ? 200 : 400, 'application/json', JSON.stringify(r));
    }
    if (url.pathname === '/api/notify/log') return send(200, 'application/json', JSON.stringify(notifyLog));
    if (url.pathname === '/api/watch/refresh' && req.method === 'POST') {
      prCache.clear();
      return watchTick().then(() => send(200, 'application/json', JSON.stringify(watch)));
    }
    if (url.pathname === '/api/watch/sent' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(); });
      req.on('end', () => {
        let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
        const ok = markSent(b);
        send(ok ? 200 : 409, 'application/json', JSON.stringify({ ok }));
      });
      return;
    }
    if (url.pathname === '/api/detail') {
      const d = detail(url.searchParams.get('file'));
      return d ? send(200, 'application/json', JSON.stringify(d)) : send(404, 'application/json', '{"error":"not found"}');
    }
    send(404, 'text/plain', 'not found');
  } catch (e) {
    send(500, 'application/json', JSON.stringify({ error: String(e && e.stack || e) }));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Claude sessions dashboard${DEMO ? ' (demo data)' : ''}: http://127.0.0.1:${PORT}`));
