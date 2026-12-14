// Tile content that is typed out rather than shown all at once: a file being
// written, a shell command and its output, and an edit replayed inside the
// file it was made to. Each player owns its tile's body and is stepped once a
// frame with the time it has left; see View.play in render.js.
//
//   frame(dt, timeLeft, view) -> { changed, target, snap, ahead }
//
// `timeLeft` is how long until the typing should be finished (Infinity while
// the thing is still happening). `target` is where the body should be scrolled
// to: a position, Infinity for the end, or null to leave it alone. `snap` asks
// for exactly that position instead of easing towards it. `ahead` is roughly
// how much height is still to be typed below the last line (Infinity when
// there is no telling); the view keeps that much room there, up to a limit,
// so the typing is not on the tile's bottom edge until the text runs out.
import { TYPE, LIMITS } from './config.js';
import { highlightLines } from './markdown.js';
import { esc } from './util.js';

// ---------------------------------------------------------------- characters

const UNESCAPES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'", '&#39;': "'" };

// One highlighted line as runs of plain text, each with the classes around it,
// so the line can be cut at any character.
function chunksOf(html) {
  const out = [];
  const open = [];
  const re = /<span class="([^"]*)">|<\/span>|[^<]+/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) open.push(m[1]);
    else if (m[0] === '</span>') open.pop();
    else out.push({ c: open.slice(), t: m[0].replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, (e) => UNESCAPES[e]) });
  }
  return out;
}

const BREAK = { c: [], t: '\n' };
const CARET = { caret: true, c: [], t: '' };
const CARET_HTML = '<span class="caret"></span>';

const joinLines = (lines) => lines.flatMap((chunks, i) => (i ? [BREAK, ...chunks] : chunks));
const lengthOf = (chunks) => chunks.reduce((n, x) => n + x.t.length, 0);

function slice(chunks, from, to) {
  const out = [];
  let at = 0;
  for (const x of chunks) {
    const end = at + x.t.length;
    if (end > from && at < to) out.push({ ...x, t: x.t.slice(Math.max(0, from - at), to - at) });
    at = end;
    if (at >= to) break;
  }
  return out;
}

function textHtml(x, text) {
  let html = esc(text);
  for (let i = x.c.length - 1; i >= 0; i--) html = `<span class="${x.c[i]}">${html}</span>`;
  return x.sel ? `<mark class="sel">${html}</mark>` : html;
}

// The HTML of each line the chunks make up.
function rowsOf(chunks) {
  const rows = [''];
  for (const x of chunks) {
    if (x.caret) {
      rows[rows.length - 1] += CARET_HTML;
      continue;
    }
    x.t.split('\n').forEach((part, i) => {
      if (i) {
        if (x.sel) rows[rows.length - 1] += '<mark class="sel"> </mark>'; // the line break is selected too
        rows.push('');
      }
      if (part) rows[rows.length - 1] += textHtml(x, part);
    });
  }
  return rows;
}

const smooth = (t) => t * t * (3 - 2 * t);
const countBreaks = (text) => {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

// ---------------------------------------------------------------- timeline

// A list of steps, each with a natural length in milliseconds. It plays at
// that pace when there is time to spare and faster when there is not, so the
// last step always ends by the time allowed. Steps marked `fixed` (scrolls,
// pauses) are hurried less than typing is.
class Timeline {
  constructor(steps) {
    this.steps = steps;
    this.i = 0;
    this.at = 0; // milliseconds into the current step
    this.left = steps.reduce((sum, s) => sum + s.dur, 0);
  }

  get done() {
    return this.i >= this.steps.length;
  }

  get step() {
    return this.steps[this.i];
  }

  // 0..1 through the current step
  get t() {
    const step = this.steps[this.i];
    return step && step.dur > 0 ? Math.min(1, this.at / step.dur) : 1;
  }

  advance(dt, timeLeft) {
    if (this.done) return;
    let budget = Infinity;
    if (timeLeft > 0) {
      let speed = Math.max(1, this.left / timeLeft);
      if (this.step.fixed) speed = Math.min(speed, TYPE.maxFixedSpeed);
      budget = dt * speed;
    }
    while (!this.done && budget > 0) {
      const room = this.step.dur - this.at;
      if (budget >= room) {
        budget -= room;
        this.left -= room;
        this.at = 0;
        this.i++;
      } else {
        this.at += budget;
        this.left -= budget;
        budget = 0;
      }
    }
  }
}

// ---------------------------------------------------------------- a file being written

export class WritePlayer {
  constructor(body, { content, lang }) {
    const all = highlightLines(String(content ?? '').replace(/\r/g, ''), lang);
    this.more = Math.max(0, all.length - LIMITS.codeLines);
    this.lines = all.slice(0, LIMITS.codeLines).map(chunksOf);
    this.lengths = this.lines.map(lengthOf);
    this.total = this.lengths.reduce((sum, n) => sum + n + 1, 0); // each line break is a keystroke too
    body.innerHTML = '<div class="code"></div>';
    this.box = body.firstChild;
    this.rows = []; // the .src element of each line begun
    this.line = 0; // the line the caret is on
    this.before = 0; // characters on the lines above it
    this.shown = -1;
    this.finished = false;
    this.timeline = new Timeline([
      { kind: 'lead', dur: TYPE.leadMs, fixed: true },
      { kind: 'type', dur: (this.total / TYPE.cps) * 1000 },
    ]);
  }

  row(i) {
    while (this.rows.length <= i) {
      const row = document.createElement('div');
      row.className = 'ln';
      row.innerHTML = `<span class="no">${this.rows.length + 1}</span><span class="src"></span>`;
      this.box.append(row);
      this.rows.push(row.lastChild);
    }
    return this.rows[i];
  }

  frame(dt, timeLeft, view) {
    if (this.finished) return { changed: false, target: Infinity };
    const tl = this.timeline;
    tl.advance(dt, timeLeft);
    const chars = tl.done ? this.total : tl.step.kind === 'type' ? Math.floor(tl.t * this.total) : 0;
    const last = this.lines.length - 1;
    if (chars === this.shown && !tl.done) return { changed: false, target: Infinity, ahead: (last - this.line) * view.line };
    this.shown = chars;
    while (this.line < last && chars > this.before + this.lengths[this.line]) {
      this.row(this.line).innerHTML = rowsOf(this.lines[this.line])[0] || ' ';
      this.before += this.lengths[this.line] + 1;
      this.line++;
    }
    const chunks = this.lines[this.line];
    if (tl.done) {
      this.row(this.line).innerHTML = rowsOf(chunks)[0] || ' ';
      if (this.more) this.box.insertAdjacentHTML('beforeend', `<div class="more">… ${this.more} more lines</div>`);
      this.finished = true;
    } else {
      this.row(this.line).innerHTML = rowsOf([...slice(chunks, 0, chars - this.before), CARET])[0];
    }
    return { changed: true, target: Infinity, ahead: this.finished ? 0 : (last - this.line) * view.line };
  }
}

// ---------------------------------------------------------------- a shell command and its output

// The command is typed, then there is a pause, then the output. Output from a
// command that is still running is shown as it arrives; output that turned up
// all at once is spread over the time left.
export class ShellPlayer {
  constructor(body) {
    body.innerHTML = `<div class="cmd"><span class="ps">$</span> <span class="typed"></span>${CARET_HTML}</div><pre class="out" hidden></pre>`;
    this.cmdEl = body.querySelector('.typed');
    this.cmdCaret = body.querySelector('.caret');
    this.outEl = body.querySelector('pre');
    this.outText = document.createTextNode('');
    this.outCaret = this.cmdCaret.cloneNode();
    this.outEl.append(this.outText, this.outCaret);
    this.command = '';
    this.output = '';
    this.running = true;
    this.cmdAt = 0; // characters typed so far; fractional between frames
    this.pauseLeft = TYPE.pauseMs;
    this.outAt = 0;
    this.cmdShown = -1;
    this.outShown = 0;
    this.carets = '';
  }

  update({ command, output, typedLive, running }) {
    this.command = command;
    if (typedLive) this.cmdAt = command.length; // the model was seen writing it; that was the typing
    if (!output.startsWith(this.output.slice(0, Math.max(0, this.outShown)))) {
      // not the same text with more on the end (a long output lost its start): show it as it stands
      this.outAt = output.length;
      this.outShown = -1;
    }
    this.output = output;
    this.running = running;
  }

  frame(dt, timeLeft, view) {
    const cmdLen = this.command.length;
    const outLen = this.output.length;
    const cmdRate = Math.max(TYPE.commandCps, (cmdLen / TYPE.commandMaxMs) * 1000) / 1000; // characters a millisecond
    let outRate = TYPE.outputCps / 1000;
    if (this.running) outRate = Math.max(outRate, (outLen - this.outAt) / TYPE.liveCatchUpMs);
    const work = (cmdLen - this.cmdAt) / cmdRate + this.pauseLeft + (outLen - this.outAt) / outRate;
    if (work > 0) {
      let budget = timeLeft > 0 ? dt * Math.max(1, work / timeLeft) : Infinity;
      let use = Math.min(budget, (cmdLen - this.cmdAt) / cmdRate);
      this.cmdAt = use === budget ? this.cmdAt + use * cmdRate : cmdLen;
      budget -= use;
      use = Math.min(budget, this.pauseLeft);
      this.pauseLeft = use === budget ? this.pauseLeft - use : 0;
      budget -= use;
      use = Math.min(budget, (outLen - this.outAt) / outRate);
      this.outAt = use === budget ? this.outAt + use * outRate : outLen;
    }

    let changed = false;
    const cmdShown = Math.min(cmdLen, Math.floor(this.cmdAt + 1e-6));
    if (cmdShown !== this.cmdShown) {
      this.cmdShown = cmdShown;
      this.cmdEl.textContent = this.command.slice(0, cmdShown);
      changed = true;
    }
    const outShown = Math.min(outLen, Math.floor(this.outAt + 1e-6));
    if (outShown !== this.outShown) {
      if (this.outShown >= 0 && outShown > this.outShown) this.outText.appendData(this.output.slice(this.outShown, outShown));
      else this.outText.data = this.output.slice(0, outShown);
      this.outShown = outShown;
      this.outEl.hidden = outShown === 0;
      changed = true;
    }
    // The caret waits after the command until there is output, then leads the output.
    const busy = this.running || work > 0;
    const carets = !busy ? '' : outShown > 0 ? 'out' : 'cmd';
    if (carets !== this.carets) {
      this.carets = carets;
      this.cmdCaret.hidden = carets !== 'cmd';
      this.outCaret.hidden = carets !== 'out';
      changed = true;
    }
    // A running command may print any amount more; a finished one, what is left of its output.
    const ahead = this.running ? Infinity : outShown < outLen ? countBreaks(this.output.slice(outShown)) * view.line : 0;
    return { changed, target: Infinity, ahead };
  }
}

// ---------------------------------------------------------------- an edit, replayed in its file

// The longest stretch the two texts share at each end, pulled back to word
// boundaries so that whole words are replaced rather than parts of them.
function sharedEnds(a, b) {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let q = 0;
  while (q < max - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const word = (s, i) => i >= 0 && i < s.length && /\w/.test(s[i]);
  while (p > 0 && word(a, p - 1) && (word(a, p) || word(b, p))) p--;
  while (q > 0 && word(a, a.length - q) && (word(a, a.length - q - 1) || word(b, b.length - q - 1))) q--;
  return [p, q];
}

// Works out what to show for an edit: the stretches of the file ("windows",
// the whole file when it is small enough and we have all of it) and, within
// them, each place that changed (a "run": some old lines giving way to new).
function planEdit(original, rawHunks) {
  const hunks = rawHunks
    .map((h) => {
      const lines = (h.lines || []).filter((l) => l[0] !== '\\').map((l) => ({ sign: l[0], text: l.slice(1).replace(/\r$/, '') }));
      return { oldStart: Math.max(1, h.oldStart || 1), oldCount: lines.filter((l) => l.sign !== '+').length, lines };
    })
    .sort((a, b) => a.oldStart - b.oldStart);

  // The file as it was. The forwarder shortens very long files, which leaves
  // only the top of this one; anything further down comes from the patch.
  let old = [];
  let complete = false;
  if (typeof original === 'string') {
    const text = original.replace(/\r/g, '');
    complete = !/…\[\+\d+ chars\]$/.test(text);
    old = text.split('\n');
    if (!complete || old[old.length - 1] === '') old.pop(); // a cut-off line, or the nothing after a final line break
  }
  let known = old.length;
  // The patch has to agree with the file; if it does not, go by the patch alone.
  const agrees = hunks.every((h) => {
    let n = h.oldStart;
    for (const line of h.lines) {
      if (line.sign === '+') continue;
      if (n <= known ? old[n - 1] !== line.text : complete) return false;
      n++;
    }
    return true;
  });
  if (!agrees) {
    known = 0;
    complete = false;
  }
  const fromPatch = new Map(); // old line number -> text, for lines we only know from the patch
  for (const h of hunks) {
    let n = h.oldStart;
    for (const line of h.lines) if (line.sign !== '+') fromPatch.set(n++, line.text);
  }
  const lineAt = (n) => (n <= known ? old[n - 1] : fromPatch.get(n) ?? '');

  const whole = complete && known <= LIMITS.editFileLines;
  let ranges;
  if (whole) ranges = [[1, known]];
  else {
    const around = LIMITS.editContextLines;
    ranges = [];
    for (const h of hunks) {
      const end = h.oldStart + h.oldCount - 1;
      const r = end <= known ? [Math.max(1, h.oldStart - around), Math.min(known, end + around)] : [h.oldStart, end];
      const last = ranges[ranges.length - 1];
      if (last && r[0] <= last[1] + 1) {
        last[0] = Math.min(last[0], r[0]);
        last[1] = Math.max(last[1], r[1]);
      } else ranges.push(r);
    }
  }

  const windows = ranges.map(([a, b]) => {
    const oldLines = [];
    for (let n = a; n <= b; n++) oldLines.push(lineAt(n));
    return { a, b, oldLines, newLines: [], parts: [] }; // parts: { from, to } unchanged old lines, or { run }
  });
  hunks.forEach((h) => {
    const w = windows.find((x) => h.oldStart <= Math.max(x.a, x.b)) || windows[windows.length - 1];
    (w.hunks ||= []).push(h);
  });
  for (const w of windows) {
    let o = 0; // old lines of the window dealt with so far
    const same = (to) => {
      if (to <= o) return;
      const last = w.parts[w.parts.length - 1];
      if (last && !last.run && last.to === o) last.to = to;
      else w.parts.push({ from: o, to });
      w.newLines.push(...w.oldLines.slice(o, to));
      o = to;
    };
    for (const h of w.hunks || []) {
      same(Math.min(w.oldLines.length, h.oldStart - w.a));
      let run = null;
      for (const line of h.lines) {
        if (line.sign === ' ') {
          run = null;
          same(o + 1);
        } else {
          if (!run) w.parts.push({ run: (run = { oldAt: o, oldN: 0, newAt: w.newLines.length, newN: 0 }) });
          if (line.sign === '-') {
            run.oldN++;
            o++;
          } else {
            run.newN++;
            w.newLines.push(line.text);
          }
        }
      }
    }
    same(w.oldLines.length);
  }
  return { windows, more: !whole && !(complete && ranges.length && ranges[ranges.length - 1][1] >= known) };
}

export class EditPlayer {
  constructor(body, { original, hunks, lang }) {
    const { windows, more } = planEdit(original, hunks);
    this.runs = [];
    const row = (html) => `<div class="ln"><span class="no"></span><span class="src">${html || ' '}</span></div>`;
    // Line numbers are a CSS counter, so they stay right as lines come and go.
    let html = `<div class="code live" style="counter-reset: ln ${windows.length ? windows[0].a - 1 : 0}">`;
    windows.forEach((w, i) => {
      if (i) html += `<div class="gap" style="counter-increment: ln ${Math.max(0, w.a - windows[i - 1].b - 1)}">⋯</div>`;
      else if (w.a > 1) html += '<div class="gap">⋯</div>';
      const oldHtml = highlightLines(w.oldLines.join('\n'), lang);
      const newHtml = highlightLines(w.newLines.join('\n'), lang);
      for (const part of w.parts) {
        const run = part.run;
        if (!run) {
          for (let j = part.from; j < part.to; j++) html += row(oldHtml[j]);
          continue;
        }
        run.oldText = w.oldLines.slice(run.oldAt, run.oldAt + run.oldN).join('\n');
        run.newText = w.newLines.slice(run.newAt, run.newAt + run.newN).join('\n');
        [run.p, run.q] = sharedEnds(run.oldText, run.newText);
        run.selN = run.oldText.length - run.p - run.q; // characters selected, then replaced
        run.typeN = run.newText.length - run.p - run.q; // characters typed in their place
        if (!run.selN && !run.typeN && run.oldN === run.newN) {
          for (let j = 0; j < run.newN; j++) html += row(newHtml[run.newAt + j]); // nothing really changed here
          continue;
        }
        run.oldChunks = joinLines(oldHtml.slice(run.oldAt, run.oldAt + run.oldN).map(chunksOf));
        run.newChunks = joinLines(newHtml.slice(run.newAt, run.newAt + run.newN).map(chunksOf));
        run.firstRow = countBreaks(run.newText.slice(0, run.p)); // the first line the typing touches
        run.els = [];
        run.state = '';
        this.runs.push(run);
        html += '<div class="run"></div>';
      }
    });
    if (more) html += '<div class="gap">⋯</div>';
    body.innerHTML = html + '</div>';
    body.querySelectorAll('.run').forEach((wrap, i) => (this.runs[i].wrap = wrap));

    const steps = [{ kind: 'lead', dur: TYPE.leadMs, fixed: true }];
    this.runs.forEach((run, index) => {
      run.index = index;
      this.draw(run, 'old', 0);
      steps.push({ kind: 'scroll', run, dur: TYPE.scrollMs, fixed: true });
      if (run.selN) steps.push({ kind: 'select', run, dur: TYPE.selectMs, fixed: true });
      if (run.typeN) steps.push({ kind: 'type', run, dur: (run.typeN / TYPE.cps) * 1000 });
      steps.push({ kind: 'hold', run, dur: TYPE.holdMs, fixed: true });
    });
    this.timeline = new Timeline(steps);
    this.settled = 0; // runs before this one are finished
    this.scrollStep = null;
    this.scrollFrom = 0;
    this.finished = false;
  }

  // Puts a run's lines on screen as they stand at one moment of its edit.
  draw(run, state, amount) {
    const key = `${state}:${amount}`;
    if (key === run.state) return;
    run.state = key;
    const { p, q, oldChunks, newChunks } = run;
    let rows;
    let tintTo = -1; // lines from firstRow to here are marked as changed
    run.caretRow = 0;
    if (state === 'old') rows = run.oldN ? rowsOf(oldChunks) : [];
    else if (state === 'select') {
      const end = run.oldText.length;
      rows = rowsOf([...slice(oldChunks, 0, p), ...slice(oldChunks, p, p + amount).map((x) => ({ ...x, sel: true })), ...slice(oldChunks, p + amount, end)]);
      run.caretRow = countBreaks(run.oldText.slice(0, p));
    } else if (state === 'type') {
      const end = run.newText.length;
      rows = rowsOf([...slice(newChunks, 0, p + amount), CARET, ...slice(newChunks, end - q, end)]);
      tintTo = run.caretRow = run.firstRow + countBreaks(run.newText.slice(p, p + amount));
    } else {
      rows = run.newN ? rowsOf(newChunks) : [];
      if (run.typeN) tintTo = run.firstRow + countBreaks(run.newText.slice(p, p + run.typeN));
      run.caretRow = Math.max(0, tintTo);
    }
    const els = run.els;
    while (els.length > rows.length) els.pop().row.remove();
    rows.forEach((html, i) => {
      let el = els[i];
      if (!el) {
        const rowEl = document.createElement('div');
        rowEl.innerHTML = '<span class="no"></span><span class="src"></span>';
        run.wrap.append(rowEl);
        el = els[i] = { row: rowEl, src: rowEl.lastChild, html: null, cls: '' };
      }
      const cls = i >= run.firstRow && i <= tintTo ? 'ln add' : 'ln';
      if (cls !== el.cls) el.row.className = el.cls = cls;
      if (html !== el.html) {
        el.html = html;
        el.src.innerHTML = html || ' ';
      }
    });
  }

  frame(dt, timeLeft, view) {
    if (this.finished) return { changed: false, target: null };
    const tl = this.timeline;
    tl.advance(dt, timeLeft);
    const step = tl.done ? null : tl.step;
    const upTo = step?.run ? step.run.index : step ? 0 : this.runs.length;
    for (; this.settled < upTo; this.settled++) this.draw(this.runs[this.settled], 'done', 0);
    if (!step) {
      this.finished = true;
      return { changed: true, target: null };
    }
    const run = step.run;
    if (!run) return { changed: false, target: null }; // the beat before the first edit
    const place = (el) => el.offsetTop - view.h * 0.35; // keeps the line a third of the way down
    if (step.kind === 'scroll') {
      if (this.scrollStep !== step) {
        this.scrollStep = step;
        this.scrollFrom = view.scroll;
      }
      return { changed: false, target: this.scrollFrom + (place(run.wrap) - this.scrollFrom) * smooth(tl.t), snap: true };
    }
    // The selection sweeps across, then rests a moment before it is typed over.
    if (step.kind === 'select') this.draw(run, 'select', Math.ceil(run.selN * Math.min(1, tl.t / 0.6)));
    else if (step.kind === 'type') this.draw(run, 'type', Math.floor(run.typeN * tl.t));
    else this.draw(run, 'done', 0);
    return { changed: true, target: place(run.els[run.caretRow]?.row || run.wrap) };
  }
}
