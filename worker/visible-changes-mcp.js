#!/usr/bin/env node
'use strict';

// Build-turn bridge for declaring WHAT the implementing agent changed in the
// UI, so the shots agent can take before/after shots of it. It cannot take
// or publish shots and has no broader platform surface; the server validates
// the same v1 contract used by submission APIs.

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const { McpServer } = require('/usr/local/lib/node_modules/@modelcontextprotocol/sdk/dist/cjs/server/mcp.js');
const { StdioServerTransport } = require('/usr/local/lib/node_modules/@modelcontextprotocol/sdk/dist/cjs/server/stdio.js');
const { z } = require('/usr/local/lib/node_modules/zod');

// The change's own code, sent with a declaration so Homeroom can name a
// model call its words do not (src/services/shots-model-calls.js). A build
// usually declares before its commits are pushed, so the server cannot read
// them from GitHub yet. Bounded to stay under the 100kb JSON body limit.
const CODE_FILE = /\.(?:[cm]?js|tsx?)$/;
const MAX_DIFF_CHARS = 60000;
const execFileAsync = promisify(execFile);

// One untracked code file as an all-added unified-diff section.
function allAdded(path, text) {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n`
    + `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
}

// The working tree's code against where HEAD meets origin/main: committed
// and uncommitted tracked changes, plus each untracked code file. Best
// effort and bounded to 10 seconds; null when git cannot answer, so the
// declaration still records. Nothing in the workspace is written.
async function workspaceDiff() {
  const signal = AbortSignal.timeout(10_000);
  const git = (args) => execFileAsync('git', args, {
    cwd: process.cwd(),
    maxBuffer: 20 * 1024 * 1024,
    signal,
  }).then(({ stdout }) => stdout);
  try {
    const base = (await git(['merge-base', 'HEAD', 'origin/main'])).trim();
    if (!/^[0-9a-f]{40}$/.test(base)) return null;
    let diff = await git(['diff', '-U3', base, '--', '*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx']);
    const untracked = (await git(['ls-files', '--others', '--exclude-standard']))
      .split('\n')
      .map((line) => line.trim())
      .filter((path) => path && CODE_FILE.test(path) && !/(^|\/)tests\//.test(path));
    for (const path of untracked) {
      try {
        diff += allAdded(path, await fs.readFile(path, 'utf8'));
      } catch { /* a file that vanished is simply not sent */ }
    }
    return diff.slice(0, MAX_DIFF_CHARS);
  } catch {
    return null;
  }
}

const platform = String(process.env.PLATFORM_URL || '').replace(/\/$/, '');
const sessionId = Number(process.env.SESSION_ID);
const token = String(process.env.WORKER_JWT || '');
if (!/^https?:\/\//.test(platform) || !Number.isInteger(sessionId) || sessionId <= 0 || !token) {
  process.stderr.write('Visual-intent MCP configuration is incomplete.\n');
  process.exit(1);
}

const viewport = z.object({
  name: z.string().min(1).max(32),
  width: z.number().int().min(320).max(1920),
  height: z.number().int().min(480).max(1440),
}).strict();
const story = z.object({
  id: z.string().min(1).max(96),
  claim: z.string().min(1).max(1000)
    .describe('The change in plain words, as a person reading the proposal would say it.'),
  persona: z.enum(['member', 'read_only_admin', 'full_admin', 'guest', 'invited_member', 'invited_member_listed', 'caught_up_member', 'newcomer', 'newcomer_waitlist'])
    .describe('Who is signed in. Use full_admin only for Homeroom controls that are hidden from read-only administrators; that identity exists only inside the disposable before/after builds. Use guest, a visitor who is not signed in, for what signed-out people see (a landing or sign-in page, a public app\'s guest view). On an app built on Homeroom no persona is the app\'s creator or one of its admins: the app is told who is signed in, never their role, so a screen it keeps for particular accounts cannot be shot. invited_member and invited_member_listed are Homeroom\'s own invited fixtures: private members without platform access, only on the platform\'s own paired copies. caught_up_member is Homeroom\'s own fixture member with nothing left waiting on Needs you, present only on those copies. newcomer is an account made a moment ago in its first run, with access (What do you want to make?, the tour); newcomer_waitlist is one made a moment ago without access, on the waitlist; both only on those copies.'),
  viewports: z.array(viewport).min(1).max(2),
  intent: z.object({
    startPath: z.string().min(1).max(512)
      .describe('Use a concrete relative route from an observed screen or declared check, including query and hash. Use / only when the change is visible on the home screen.'),
    steps: z.array(z.string().min(1).max(200)).min(1).max(40)
      .describe('What a person clicks or types from startPath to see the change, one short line each.'),
    checkpoint: z.string().min(1).max(500)
      .describe('What is on screen when the change is showing.'),
    focus: z.string().min(1).max(200)
      .describe('The part of the screen that changed.'),
    baseState: z.enum(['present', 'not_present']).optional()
      .describe('Use not_present only for a genuinely new screen or control; the before shot then shows where it will appear.'),
    animation: z.enum(['none', 'steps', 'motion'])
      .describe('motion when the change is movement a still cannot show (a transition, an animation); the shots agent then also records a short before and after clip.'),
    controlledFailurePath: z.string().min(6).max(512).optional()
      .describe('Only for an error state: exact same-origin /api/ GET path to block on both revisions. Set the FIRST intent.steps entry exactly to "Controlled test: deliberately block the declared API GET on both revisions." so people see the condition.'),
    controlledReply: z.object({
      path: z.string().min(6).max(512),
      method: z.enum(['GET', 'POST']),
      body: z.union([z.record(z.unknown()), z.array(z.unknown())]),
    }).strict().optional()
      .describe('Only for a state a helper model answers (a suggested name, title, short description or summary): the exact same-origin /api/ path, GET or POST, and one JSON reply of at most 16 KB. The browser answers that request with it on both builds, so neither build holds a fake. Set the FIRST intent.steps entry exactly to "Controlled test: the declared request\'s answer is a fixed reply on both revisions." Declare either this or controlledFailurePath, not both.'),
    shot: z.object({
      path: z.string().min(1).max(512)
        .describe('The same-origin address that opens the state directly, starting with "/".'),
      target: z.string().min(1).max(256)
        .describe('A CSS selector that matches exactly one element: prefer an id ("#invite-sheet") or a data-* attribute ("[data-change=invite]"). It is the element shot.'),
      actions: z.array(z.record(z.unknown())).max(5).optional()
        .describe('At most 5, after opening path, each one of {click:{role,name}}, {click:{selector}}, {fill:{selector,text}}, {press:"Enter"}, {scroll:{selector}}.'),
    }).strict().optional()
      .describe('Declare this for every change you can: Homeroom then shoots it in seconds with no model, opening path, running actions and shooting target on both builds. Use a real path and a stable id or data-* target; the steps stay for people and as the fallback.'),
    hints: z.object({
      setup: z.string().min(1).max(500).optional()
        .describe('Data or state the screen needs and how to create it through the UI as this persona, e.g. "Create a request from the + button first".'),
      expectText: z.array(z.string().min(1).max(120)).min(1).max(5).optional()
        .describe('Short visible text that shows the after build reached the change.'),
      focusTarget: z.object({
        by: z.enum(['testId', 'role', 'label', 'placeholder', 'text', 'css']),
        value: z.string().min(1).max(256).optional(),
        role: z.string().min(1).max(64).optional(),
        name: z.string().min(1).max(256).optional(),
        exact: z.boolean().optional(),
      }).strict().optional()
        .describe('The element you would point a person at, as you located it while building.'),
    }).strict().optional()
      .describe('Optional shot-list hints from what you observed while building, so the shots agent can go straight to this state.'),
  }).strict(),
}).strict();
const intentSchema = {
  version: z.literal(1),
  impact: z.enum(['ui', 'motion', 'none']),
  rationale: z.string().min(1).max(1000),
  stories: z.array(story).max(3),
};

async function record(intent) {
  const changeDiff = await workspaceDiff();
  const response = await fetch(`${platform}/api/internal/sessions/${sessionId}/visible-changes`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(changeDiff ? { intent, changeDiff } : { intent }),
    signal: AbortSignal.timeout(30_000),
  });
  let payload;
  try { payload = await response.json(); }
  catch { payload = { ok: false, code: 'invalid_platform_response', message: 'Homeroom returned a non-JSON response.' }; }
  if (!response.ok || payload?.ok !== true) {
    const error = new Error(String(payload?.message || `Homeroom returned HTTP ${response.status}`).slice(0, 1000));
    error.code = String(payload?.code || 'visible_changes_failed');
    throw error;
  }
  return payload;
}

const server = new McpServer(
  { name: 'usernode-visible-changes', version: '1.0.0' },
  { instructions: 'After implementing a change, declare what a person will see change, only for a visible state you reached in the running local app with representative test data. When a fresh staging copy lacks the state, seed it in this same change (the answer\'s dataNote says how); report a state you can neither reach nor seed instead of guessing. This only records the declared changes; Homeroom\'s shots agent later follows them on the before and after builds and takes the shots. A declaration describes the whole change against main, never one turn\'s commit: a later turn that changes nothing a person sees leaves the declaration and diagram alone and calls neither declare_visible_changes nor declare_diagram. A turn whose round is the shots (seed, redeclare) declares as it is asked. A turn that really removes everything a person would see declares impact "none" with a rationale that starts with "Visible part removed:".' }
);
server.registerTool('declare_visible_changes', {
  description: 'Declare 1-3 visible changes and how a person reaches each one, as you reached them in the running local app with representative test data, or impact=none with a specific rationale for a truly non-visual change. After impact none, call declare_diagram: it is the only picture voters get. Changes that show on the same screen are one declared change: name everything that differs there in its claim. Add hints (setup, expectText, focusTarget) when they would help someone else find the same state. A state that needs a server fault or background job needs a repeatable staging fixture; report that rather than guessing the steps. The answer lists the ready-made states the before/after copies hold (availableStates) and where other data comes from (dataNote), and its warnings name a persona that cannot show a change or a change that needs data the copies lack: fix that (hints.setup, or a staging seed, in this same change for a state new in it) and declare again. A declaration describes the whole change against main, never one turn\'s commit: call after implementing a change people can see, before finishing the turn. A later turn that changes nothing a person sees leaves the standing declaration and its diagram alone and calls neither declare_visible_changes nor declare_diagram; when the answer says the declaration was kept, its reason says why. A turn that really removes everything a person would see declares impact "none" with a rationale that starts with "Visible part removed:".',
  inputSchema: intentSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, async (intent) => {
  try {
    const result = await record(intent);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({
        ok: false,
        code: String(error?.code || 'visible_changes_failed'),
        message: String(error?.message || 'Could not record visual intent.').slice(0, 1000),
      }) }],
    };
  }
});

// #4490: a small diagram of the change, which Homeroom draws on its
// Needs-you card when it has no before & after shots. Data, never markup:
// src/services/diagram.js validates it, as it does submit_work's `diagram`.
const short = z.string().min(1).max(60);
// #6832: the fixed picture set a "steps" row draws its drawings from.
const PICTURES = ['two-edits', 'text-twice', 'text-once', 'merged', 'checked', 'retry', 'builds', 'cant-build', 'handed-back', 'person', 'bell', 'card', 'vote'];
const step = z.object({ pic: z.enum(PICTURES), caption: z.string().min(1).max(24), note: short.optional(), retry: z.boolean().optional() }).strict();
// A seen side: separate lines (a status, then its detail), or one paragraph
// `text` for a sentence read whole, such as a project's card sentence.
const side = z.object({ title: short, lines: z.array(short).max(2).optional(), text: z.string().min(1).max(280).optional() }).strict();
const events = z.array(short).min(1).max(4);
const diagramSchema = {
  diagram: z.union([
    z.object({ version: z.literal(1), kind: z.literal('rename'), from: short, to: short,
      places: z.array(short).max(8).optional(), note: short.optional() }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('flow'),
      before: z.array(short).min(1).max(6), after: z.array(short).min(1).max(6), note: short.optional() }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('changes'),
      rows: z.array(z.object({ op: z.enum(['added', 'changed', 'removed']), what: short, detail: short.optional() }).strict()).min(1).max(6) }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('numbers'), unit: z.string().min(1).max(12).optional(),
      rows: z.array(z.object({ label: short, before: z.number(), after: z.number() }).strict()).min(1).max(6) }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('mermaid'), source: z.string().min(1).max(2000) }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('seen'), where: short,
      look: z.enum(['status', 'notice', 'message', 'count']), before: side, after: side }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('moment'),
      before: z.object({ date: z.string().min(1).max(10), ref: z.string().min(1).max(24), lasted: short.optional(), events }).strict(),
      after: z.object({ events }).strict() }).strict(),
    z.object({ version: z.literal(1), kind: z.literal('steps'),
      before: z.array(step).min(1).max(5), after: z.array(step).min(1).max(5) }).strict(),
  ]).describe('seen, moment or steps for a change you declared with impact "none" (see declare_diagram), or one of the four fixed kinds (rename, flow, changes, numbers); mermaid only for a change declared with impact "none".'),
};

async function recordDiagram(diagram) {
  const response = await fetch(`${platform}/api/internal/sessions/${sessionId}/diagram`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ diagram }),
    signal: AbortSignal.timeout(30_000),
  });
  let payload;
  try { payload = await response.json(); }
  catch { payload = { ok: false, code: 'invalid_platform_response', message: 'Homeroom returned a non-JSON response.' }; }
  if (!response.ok || payload?.ok !== true) {
    const error = new Error(String(payload?.message || `Homeroom returned HTTP ${response.status}`).slice(0, 1000));
    error.code = String(payload?.code || 'diagram_failed');
    throw error;
  }
  return payload;
}

server.registerTool('declare_diagram', {
  description: 'Required for every change you declared with declare_visible_changes impact "none": it is the only picture voters get. For such a change prefer, in this order: kind seen when anything a person could notice changes (a status, a message, a notice, a count), with the change\'s real words, a where line, a look (status, notice, message or count) and a before and after of {title, up to 2 lines} where the lines are separate statements (a status, then its detail), or {title, text} where text is one paragraph of up to 280 characters for a sentence people read whole, such as a project\'s card sentence, sent whole and never cut into two lines; kind moment when the request reports a real incident, taken only from its own evidence, as before {date YYYY-MM-DD, ref such as "PR #6699", lasted, 1-4 events} and after {1-4 events}; or kind steps otherwise, a before row and an after row of at most 5 drawings from the fixed set (two-edits, text-twice, text-once, merged, checked, retry, builds, cant-build, handed-back, person, bell, card, vote), each with a caption of 1-3 words, at most one note a row and retry true where a step was tried again. Every text 1-60 characters, a seen side\'s text up to 280. Also recommended for a visible change that is a rename, a changed flow, a data or settings change, or a measured improvement: kind rename (from, to, the places it shows), kind flow (the old steps and the new), kind changes (rows of added/changed/removed, each in plain words), or kind numbers (before/after figures). Only for a change you declared with declare_visible_changes impact "none", and only when none of these fits, send kind mermaid with Mermaid source (at most 2000 characters and 40 lines, opening with flowchart, graph, sequenceDiagram, stateDiagram-v2, classDiagram or erDiagram; no %%{ directives, click, href, callback, or < > outside arrows). Call declare_visible_changes first. A diagram describes the whole change against main, never one turn\'s commit: calling again in the same turn replaces it, a diagram from an earlier turn is kept unless this turn replaced the standing declaration, and a turn that changes nothing a person sees leaves it alone and calls neither tool. A turn that really removes the visible part declares impact "none" with a rationale that starts with "Visible part removed:" and may then replace the diagram too.',
  inputSchema: diagramSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, async ({ diagram }) => {
  try {
    const result = await recordDiagram(diagram);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({
        ok: false,
        code: String(error?.code || 'diagram_failed'),
        message: String(error?.message || 'Could not record the diagram.').slice(0, 1000),
      }) }],
    };
  }
});

server.connect(new StdioServerTransport()).catch((error) => {
  process.stderr.write(`${String(error?.message || error).slice(0, 1000)}\n`);
  process.exit(1);
});
