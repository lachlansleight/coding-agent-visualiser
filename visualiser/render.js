// Draws the store: sessions across the stage, a mosaic of tiles inside each,
// and the commit graph in the rail. Runs once per animation frame.
import { ENV, SIZE_STEPS, LIMITS, SCROLL_PASS_SHARE, TYPE } from './config.js';
import { levelOf, isGated, replyTextOf, commandOf, shellKindOf, toolLabel } from './model.js';
import { Mosaic, layoutSessions, layoutGraph } from './layout.js';
import { renderMarkdown, highlightLines } from './markdown.js';
import { WritePlayer, ShellPlayer, EditPlayer } from './typing.js';
import { esc, clamp, relPath, baseName, langOf, fmtDuration, fmtAgo, fmtCount, truncate } from './util.js';

const GAP = 6; // space between tiles
const HEAD = 30; // session header height
const STRIP = 34; // thickness of a collapsed session
const ROW = 24; // commit graph row height
const LANE = 14; // commit graph lane width
const RESIZE_MS = 260; // a tile's eased resize, with a little over; matches .tile's transition
const LEAVE_MS = 450; // a hidden session's fade-out; matches .session.leaving

const sizeStep = (level) => {
  for (const [min, share] of SIZE_STEPS) if (level >= min) return share;
  return 0;
};

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

export class View {
  constructor(store, settings, els) {
    this.store = store;
    this.settings = settings;
    this.stage = els.stage;
    this.rail = els.rail;
    this.empty = els.empty;
    this.app = els.app;
    this.views = new Map(); // session id -> view state
    this.lastFrame = 0;
    this.measure();
    new ResizeObserver(() => this.measure()).observe(this.stage);
    this.graph = { key: '', at: 0 };
  }

  measure() {
    this.size = { w: this.stage.clientWidth, h: this.stage.clientHeight };
  }

  frame(now) {
    const dt = Math.min(120, now - (this.lastFrame || now));
    this.lastFrame = now;
    // A session that has gone quiet fades out, then gives up its place on the
    // stage. It comes back the moment it does something.
    for (const [id, v] of this.views) {
      const s = this.store.sessions.get(id);
      const gone = !s || s.hidden;
      if (gone && !v.leftAt) {
        v.leftAt = now;
        v.el.classList.add('leaving');
      } else if (!gone && v.leftAt) {
        v.leftAt = 0;
        v.el.classList.remove('leaving');
      }
      if (v.leftAt && (!s || now - v.leftAt > LEAVE_MS)) {
        v.el.remove();
        this.views.delete(id);
      }
    }
    const sessions = [...this.store.sessions.values()].filter((s) => !s.hidden || this.views.has(s.id)).sort((a, b) => a.firstSeen - b.firstSeen);
    for (const s of sessions) if (!this.views.has(s.id)) this.views.set(s.id, this.createSession(s));
    this.empty.hidden = sessions.length > 0;

    // The session that acted most recently is the one being followed.
    let focus = null;
    for (const s of sessions) if (!focus || s.lastActivity > focus.lastActivity) focus = s;

    const minOpen = this.settings.minOpenSec * 1000;
    const ease = 1 - Math.exp(-dt / LIMITS.openEaseMs);
    for (const s of sessions) {
      const v = this.views.get(s.id);
      const want =
        this.settings.expandAll ||
        v.pinned ||
        s === focus ||
        now - s.lastActivity < LIMITS.activeWindowMs ||
        (v.isOpen && now - v.openedAt < minOpen);
      if (want && !v.isOpen) v.openedAt = now;
      v.isOpen = want;
      const target = want ? 1 : 0;
      v.open += (target - v.open) * ease;
      if (Math.abs(target - v.open) < 0.003) v.open = target;
    }

    this.drawRail(focus, sessions, now);

    const stage = { x: 0, y: 0, w: this.size.w, h: this.size.h };
    const { row, rects } = layoutSessions(stage, sessions.map((s) => this.views.get(s.id)), STRIP);
    sessions.forEach((s, i) => this.drawSession(s, this.views.get(s.id), rects[i], row, now, dt, s === focus));
  }

  // ---------------------------------------------------------------- sessions

  createSession(s) {
    const el = document.createElement('section');
    el.className = 'session';
    el.innerHTML =
      '<header class="s-head" title="Click to keep this session open">' +
      '<span class="s-dot"></span><span class="s-name"></span><span class="s-phase"></span>' +
      '<span class="s-spacer"></span><span class="s-stats"></span><span class="s-pin">pinned</span>' +
      '</header><div class="s-body"></div>';
    this.stage.append(el);
    const v = {
      el,
      head: el.querySelector('.s-head'),
      dot: el.querySelector('.s-dot'),
      name: el.querySelector('.s-name'),
      phase: el.querySelector('.s-phase'),
      stats: el.querySelector('.s-stats'),
      body: el.querySelector('.s-body'),
      mosaic: new Mosaic(),
      tiles: new Map(), // tile key -> tile view
      rects: new Map(),
      open: 0,
      isOpen: false,
      openedAt: 0,
      pinned: false,
      leftAt: 0, // when it started fading out, having gone quiet
      headAt: 0,
      box: '',
    };
    v.head.addEventListener('click', () => {
      v.pinned = !v.pinned;
      el.classList.toggle('pinned', v.pinned);
    });
    return v;
  }

  drawSession(s, v, rect, row, now, dt, isFocus) {
    const box = `${rect.x.toFixed(1)},${rect.y.toFixed(1)},${rect.w.toFixed(1)},${rect.h.toFixed(1)}`;
    if (box !== v.box) {
      v.box = box;
      v.el.style.transform = `translate(${rect.x.toFixed(1)}px, ${rect.y.toFixed(1)}px)`;
      v.el.style.width = rect.w.toFixed(1) + 'px';
      v.el.style.height = rect.h.toFixed(1) + 'px';
    }
    const collapsed = v.open < 0.5;
    v.el.classList.toggle('collapsed', collapsed);
    v.el.classList.toggle('upright', collapsed && row);
    v.el.classList.toggle('focus', isFocus);

    if (now - v.headAt > 200) {
      v.headAt = now;
      this.drawHead(s, v, now);
    }

    const showBody = v.open > 0.04;
    v.body.hidden = !showBody;
    if (!showBody) return;

    // Tiles: add views for new tiles, let departed ones shrink away.
    for (const [key, tile] of s.tiles) {
      if (!v.tiles.has(key)) v.tiles.set(key, this.createTile(v, key, tile));
    }
    const weightEase = 1 - Math.exp(-dt / LIMITS.weightEaseMs);
    for (const [key, tv] of v.tiles) {
      const tile = s.tiles.get(key);
      tv.level = tile ? levelOf(tile, now) : 0;
      const target = tile ? ENV[tile.env].weight * sizeStep(tv.level) * tv.need : 0;
      tv.weight += (target - tv.weight) * weightEase;
      if (!tile && tv.weight < 0.004) {
        tv.el.remove();
        v.mosaic.remove(key);
        v.tiles.delete(key);
      }
    }

    const area = { x: GAP / 2, y: 0, w: Math.max(0, rect.w - GAP), h: Math.max(0, rect.h - HEAD - GAP / 2) };
    v.rects.clear();
    v.mosaic.layout(area, (key) => v.tiles.get(key)?.weight || 0, v.rects);

    for (const [key, tv] of v.tiles) {
      const tile = s.tiles.get(key);
      const r = v.rects.get(key);
      const w = r ? r.w - GAP : 0;
      const h = r ? r.h - GAP : 0;
      const visible = w >= 90 && h >= 22; // narrower than this holds nothing readable
      if (visible !== tv.visible) {
        tv.visible = visible;
        tv.el.hidden = !visible;
      }
      if (!visible) continue;
      const tileBox = `${(r.x + GAP / 2).toFixed(1)},${(r.y + GAP / 2).toFixed(1)},${w.toFixed(1)},${h.toFixed(1)}`;
      const moved = tileBox !== tv.box;
      if (moved) {
        tv.movedAt = now;
        tv.box = tileBox;
        tv.el.style.transform = `translate(${(r.x + GAP / 2).toFixed(1)}px, ${(r.y + GAP / 2).toFixed(1)}px)`;
        tv.el.style.width = w.toFixed(1) + 'px';
        tv.el.style.height = h.toFixed(1) + 'px';
        const size = this.fontSize(tv.kind, w, h);
        if (size !== tv.fontSize) {
          tv.fontSize = size;
          tv.el.style.setProperty('--fs', size + 'px');
        }
        tv.el.classList.toggle('short', h < 64);
      }
      if (!tile) continue;

      const gated = isGated(tile, now);
      if (gated !== tv.gated) {
        tv.gated = gated;
        tv.el.classList.toggle('gated', gated);
      }
      const level = Math.round(tv.level * 50) / 50;
      if (level !== tv.shownLevel) {
        tv.shownLevel = level;
        tv.el.style.setProperty('--level', level);
      }
      const pulse = Math.round(clamp(1 - (now - tile.pulseAt) / 700, 0, 1) * 10) / 10;
      if (pulse !== tv.shownPulse) {
        tv.shownPulse = pulse;
        tv.el.style.setProperty('--pulse', pulse);
      }

      const wait = gated ? 80 : 0;
      let drew = false;
      if (tile.version !== tv.version && now - tv.drawnAt >= wait) {
        tv.version = tile.version;
        tv.drawnAt = now;
        this.drawTile(s, tile, tv, now);
        drew = true;
      } else if (tv.meta && now - tv.metaAt > 200) {
        tv.metaAt = now;
        setText(tv.metaEl, tv.meta(now));
      }
      // A resize is eased by CSS, so the body's height is not final until that has run.
      const resized = now - tv.movedAt < RESIZE_MS;
      if (tv.player) this.play(tile, tv, now, dt, gated, drew || resized);
      else this.autoScroll(tile, tv, now, dt, gated, drew || resized);
    }
  }

  drawHead(s, v, now) {
    setText(v.name, s.name);
    const p = s.phase;
    const timed = p.name === 'thinking' || p.name === 'running' || p.name === 'writing' || p.name === 'calling';
    setText(v.phase, [p.name, p.detail && truncate(p.detail, 60), timed ? fmtDuration(now - p.since) : ''].filter(Boolean).join(' '));
    v.el.dataset.phase = p.name.replace(/\s/g, '-');
    const stats = [];
    if (s.turnStart) stats.push(fmtDuration((s.turnEnd || now) - s.turnStart));
    if (s.turnTokens) stats.push(`${fmtCount(s.turnTokens)} tokens out`);
    if (s.contextTokens) stats.push(`context ${fmtCount(s.contextTokens)}`);
    const running = [...s.agents.values()].filter((a) => !a.done).length;
    if (running) stats.push(`${running} subagent${running > 1 ? 's' : ''}`);
    if (s.model) stats.push(s.model.replace(/^claude-/, ''));
    setText(v.stats, stats.join('  ·  '));
  }

  // ---------------------------------------------------------------- tiles

  createTile(v, key, tile) {
    const el = document.createElement('article');
    el.className = 'tile';
    el.dataset.kind = tile.kind;
    el.hidden = true;
    el.innerHTML =
      '<header class="t-head"><span class="t-label"></span><span class="t-agent" hidden></span>' +
      '<span class="t-title"></span>' +
      '<span class="t-manual" hidden title="You are scrolling this panel. Click to hand it back.">manual scroll</span>' +
      '<span class="t-meta"></span></header><div class="t-body"></div>';
    v.body.append(el);
    v.mosaic.add(key, (k) => v.tiles.get(k)?.weight || 0);
    const tv = {
      el,
      kind: tile.kind,
      labelEl: el.querySelector('.t-label'),
      agentEl: el.querySelector('.t-agent'),
      titleEl: el.querySelector('.t-title'),
      metaEl: el.querySelector('.t-meta'),
      bodyEl: el.querySelector('.t-body'),
      weight: 0,
      need: 1,
      level: 0,
      version: -1,
      drawnAt: 0,
      metaAt: 0,
      meta: null,
      visible: false,
      box: '',
      movedAt: 0,
      manualEl: el.querySelector('.t-manual'),
      follow: false, // content is being written: stay with its last line
      stage: '',
      epoch: -1,
      manual: false, // the person has taken over scrolling
      overflowing: false,
      maxScroll: 0,
      scrollSet: 0,
      pass: null, // the current top-to-bottom pass: { from, start }
      player: null, // types the content out, for the tiles that do (see typing.js)
      tail: 0, // room kept under text that is still being typed, in pixels
      tailEasing: false,
    };

    // Scrolling by hand takes the panel away from the auto-scroller. It is
    // handed back by the header chip, by new content replacing the old, or
    // (while content is still being written) by scrolling back to the end.
    const body = tv.bodyEl;
    const take = () => {
      if (!tv.overflowing || tv.manual) return;
      tv.manual = true;
      tv.manualEl.hidden = false;
    };
    body.addEventListener('wheel', take, { passive: true });
    body.addEventListener('touchmove', take, { passive: true });
    body.addEventListener('pointerdown', (e) => {
      if (e.offsetX >= body.clientWidth) take(); // a press on the scrollbar
    });
    body.addEventListener('scroll', () => {
      if (tv.manual && tv.follow && body.scrollTop >= body.scrollHeight - body.clientHeight - 2) this.handBack(tv);
    });
    tv.manualEl.addEventListener('click', () => this.handBack(tv));
    return tv;
  }

  handBack(tv) {
    tv.manual = false;
    tv.manualEl.hidden = true;
    tv.pass = null;
    tv.scrollSet = tv.bodyEl.scrollTop;
  }

  fontSize(kind, w, h) {
    const side = Math.sqrt(w * h);
    const raw = kind === 'reply' ? clamp(side / 30, 13, 21) : kind === 'thinking' || kind === 'prompt' || kind === 'agent' ? clamp(side / 34, 12, 17) : clamp(side / 42, 10.5, 14);
    return Math.round(raw * 2) / 2;
  }

  // Content taller than its tile is scrolled for the viewer. While it is still
  // being written the tile stays with the newest line. Otherwise it makes one
  // pass from where it is to the end, spread over most of the tile's release
  // (SCROLL_PASS_SHARE), so the whole of it has gone by before the tile fades out.
  autoScroll(tile, tv, now, dt, gated, changed) {
    const body = tv.bodyEl;
    // a file seen being written by the model is typing too, with no telling how much is to come
    const tailed = this.tail(tv, tv.follow && gated && tile.kind === 'file' ? Infinity : 0, dt);
    if (changed || tailed) this.measureOverflow(tv);
    if (tv.manual || !tv.overflowing) return;
    let target;
    if (tv.follow) target = tv.maxScroll;
    else if (gated) {
      tv.pass = null; // still happening: the pass belongs to the release
      return;
    } else {
      if (!tv.pass) tv.pass = { from: Math.min(body.scrollTop, tv.maxScroll), start: now };
      let end = Math.max(tile.offAt, tile.holdUntil) + ENV[tile.env].release * SCROLL_PASS_SHARE;
      if (tile.decayFrom) end = Math.min(end, tile.decayFrom + LIMITS.turnDecayMs * SCROLL_PASS_SHARE);
      const span = end - tv.pass.start;
      const done = span > 0 ? clamp((now - tv.pass.start) / span, 0, 1) : 1;
      target = tv.pass.from + (tv.maxScroll - tv.pass.from) * done;
    }
    if (changed || Math.abs(target - tv.scrollSet) >= 0.5) {
      tv.scrollSet = target;
      body.scrollTop = target;
    }
  }

  // Leaves room under text that is still being typed, so that its newest line
  // sits TYPE.frontAt of the way down the tile instead of on the bottom edge.
  // `ahead` is the height still to come: the room is never more than that, so
  // the last lines run on down and the finished text fills the tile.
  tail(tv, ahead, dt) {
    const wanted = Math.min(tv.bodyEl.clientHeight * (1 - TYPE.frontAt), ahead);
    if (wanted === tv.tail) return false;
    // A line or two of difference is the typing itself and is kept in step
    // with it; anything bigger (typing starting or stopping) is eased.
    if (Math.abs(wanted - tv.tail) > tv.fontSize * 3) tv.tailEasing = true;
    let next = tv.tailEasing ? tv.tail + (wanted - tv.tail) * (1 - Math.exp(-dt / TYPE.tailEaseMs)) : wanted;
    if (Math.abs(wanted - next) < 0.5) {
      next = wanted;
      tv.tailEasing = false;
    }
    tv.tail = next;
    tv.bodyEl.style.setProperty('--tail', next.toFixed(1) + 'px');
    return true;
  }

  measureOverflow(tv) {
    const body = tv.bodyEl;
    tv.maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
    const overflowing = tv.maxScroll > 1;
    if (overflowing !== tv.overflowing) {
      tv.overflowing = overflowing;
      tv.el.classList.toggle('overflowing', overflowing);
      if (!overflowing && tv.manual) this.handBack(tv);
    }
  }

  // Content that is typed out: the player is given the time it has left (the
  // typing is to be done TYPE.share of the way through the tile's release) and
  // says where the view should be, which is eased to unless it asks otherwise.
  play(tile, tv, now, dt, gated, changed) {
    const body = tv.bodyEl;
    let timeLeft = Infinity; // still happening: no end in sight yet
    if (!gated) {
      let end = Math.max(tile.offAt, tile.holdUntil) + ENV[tile.env].release * TYPE.share;
      if (tile.decayFrom) end = Math.min(end, tile.decayFrom + LIMITS.turnDecayMs * TYPE.share);
      timeLeft = end - now;
    }
    const step = tv.player.frame(dt, timeLeft, { h: body.clientHeight, scroll: tv.scrollSet, line: tv.fontSize * 1.42 });
    const tailed = this.tail(tv, step.ahead || 0, dt);
    if (step.changed || changed || tailed) this.measureOverflow(tv);
    if (tv.manual || step.target == null) return;
    const target = clamp(step.target, 0, tv.maxScroll);
    let next = step.snap ? target : tv.scrollSet + (target - tv.scrollSet) * (1 - Math.exp(-dt / TYPE.scrollEaseMs));
    // Following the end of fast output, the easing must not fall far behind,
    // or the newest line slides back down towards the bottom edge.
    if (step.target === Infinity) next = Math.max(next, target - tv.fontSize * 0.8);
    if (Math.abs(target - next) < 0.5) next = target;
    if (next !== tv.scrollSet) {
      tv.scrollSet = next;
      body.scrollTop = next;
    }
  }

  drawTile(s, tile, tv, now) {
    const draw = DRAW[tile.kind] || DRAW.tool;
    const out = draw(s, tile, now, this.store);
    tv.el.dataset.tone = out.tone;
    setText(tv.labelEl, out.label);
    setText(tv.titleEl, out.title || '');
    tv.titleEl.title = out.title || '';
    const agent = this.store.agentOf(s, tile);
    tv.agentEl.hidden = !agent;
    if (agent) setText(tv.agentEl, agent.type);
    tv.el.classList.toggle('sub', !!agent);
    tv.meta = typeof out.meta === 'function' ? out.meta : null;
    setText(tv.metaEl, typeof out.meta === 'function' ? out.meta(now) : out.meta || '');
    let play = out.play;
    if (play && tv.player?.key !== play.key) {
      try {
        tv.player = play.create(tv.bodyEl);
        tv.player.key = play.key;
      } catch (e) {
        console.error('could not animate tile:', e);
        play = null;
      }
    }
    if (play) tv.player.update?.(play);
    else {
      tv.player = null;
      tv.bodyEl.innerHTML = typeof out.html === 'function' ? out.html() : out.html;
    }
    tv.need = out.need;
    tv.follow = out.scroll === 'follow';
    // New content in place of the old (not more of the same) starts again from the top.
    const stage = play ? play.key : out.stage || '';
    if (tile.epoch !== tv.epoch || stage !== tv.stage) {
      tv.epoch = tile.epoch;
      tv.stage = stage;
      if (tv.manual) this.handBack(tv);
      tv.pass = null;
      tv.scrollSet = 0;
      tv.bodyEl.scrollTop = 0;
    }
  }

  // ---------------------------------------------------------------- commit graph

  drawRail(focus, sessions, now) {
    // Follow the focused session's repository; fall back to any session that has one.
    const s = (focus?.git && focus) || sessions.find((x) => x.git) || null;
    const show = this.settings.showGraph && !!s && this.app.clientWidth >= 760;
    if (this.app.classList.contains('with-rail') !== show) this.app.classList.toggle('with-rail', show);
    if (!show) return;
    const rows = Math.max(1, Math.floor((this.rail.clientHeight - 40) / ROW));
    const key = `${s.id}:${s.git.version}:${rows}`;
    if (key === this.graph.key && now - this.graph.at < 30000) return;
    this.graph = { key, at: now };

    const commits = s.git.commits.slice(0, rows);
    const { rows: placed, edges, width } = layoutGraph(commits);
    const x = (col) => 12 + col * LANE;
    const y = (row) => row * ROW + ROW / 2;
    const bottom = commits.length * ROW;
    const paths = edges.map((e) => {
      const x1 = x(e.fromCol);
      const y1 = y(e.fromRow);
      const xl = x(e.lane);
      const x2 = x(e.toCol);
      const y2 = e.toRow === null ? bottom : y(e.toRow);
      let d = `M${x1} ${y1}`;
      let yy = y1;
      if (xl !== x1) {
        yy = Math.min(y2, y1 + ROW);
        d += ` C${x1} ${y1 + ROW / 2} ${xl} ${y1 + ROW / 2} ${xl} ${yy}`;
      }
      if (x2 !== xl && e.toRow !== null) {
        const turn = Math.max(yy, y2 - ROW);
        d += ` L${xl} ${turn} C${xl} ${turn + ROW / 2} ${x2} ${turn + ROW / 2} ${x2} ${y2}`;
      } else d += ` L${xl} ${y2}`;
      return `<path d="${d}" class="lane-${e.lane % 6}"/>`;
    });
    const dots = placed.map((r, i) => `<circle cx="${x(r.col)}" cy="${y(i)}" r="${r.commit.sha === s.git.head ? 5 : 3.5}" class="lane-${r.col % 6}${r.commit.sha === s.git.head ? ' head' : ''}"/>`);
    const pad = 12 + width * LANE + 4;
    const list = placed.map((r) => {
      const c = r.commit;
      const arrived = s.git.arrivals.get(c.sha);
      const fresh = arrived && now - arrived < 30000;
      const refs = c.refs
        .map((ref) => ref.replace(/^HEAD -> /, '').replace(/^tag: /, ''))
        .filter((ref) => ref && ref !== 'HEAD' && !ref.includes('/HEAD'))
        .slice(0, 2)
        .map((ref) => `<span class="g-ref">${esc(truncate(ref, 18))}</span>`)
        .join('');
      return (
        `<div class="g-row${fresh ? ' fresh' : ''}${c.sha === s.git.head ? ' head' : ''}" style="padding-left:${pad}px" title="${esc(c.subject)}">` +
        `<span class="g-subject">${esc(truncate(c.subject, LIMITS.commitSubjectChars))}</span>${refs}` +
        `<span class="g-meta">${fmtAgo(c.time, now)}</span></div>`
      );
    });
    this.rail.innerHTML =
      `<div class="g-head"><span class="g-repo">${esc(baseName(s.git.cwd))}</span><span class="g-branch">${esc(s.git.branch)}</span></div>` +
      `<div class="g-rows"><svg width="${pad}" height="${bottom}" viewBox="0 0 ${pad} ${bottom}">${paths.join('')}${dots.join('')}</svg>${list.join('')}</div>`;
  }
}

// ---------------------------------------------------------------- tile content

const linesOf = (text) => (text ? text.split('\n').length : 0);
const needFor = (lines, per, lo = 0.45, hi = 1.6) => clamp(lines / per, lo, hi);

function codeHtml(text, lang, startLine, fromEnd) {
  let lines = highlightLines(text.replace(/\r/g, ''), lang);
  let first = startLine;
  let cut = 0;
  if (lines.length > LIMITS.codeLines) {
    cut = lines.length - LIMITS.codeLines;
    if (fromEnd) {
      lines = lines.slice(cut);
      first += cut;
    } else lines = lines.slice(0, LIMITS.codeLines);
  }
  const rows = lines.map((html, i) => `<div class="ln"><span class="no">${first + i}</span><span class="src">${html || ' '}</span></div>`);
  if (cut && !fromEnd) rows.push(`<div class="more">… ${cut} more lines</div>`);
  return `<div class="code">${rows.join('')}</div>`;
}

function patchHtml(hunks, lang) {
  const out = [];
  hunks.forEach((hunk, n) => {
    if (n) out.push('<div class="gap">⋯</div>');
    const html = highlightLines(hunk.lines.map((l) => l.slice(1)).join('\n'), lang);
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    hunk.lines.forEach((line, i) => {
      const sign = line[0];
      const cls = sign === '+' ? 'add' : sign === '-' ? 'del' : '';
      const no = sign === '-' ? oldNo++ : sign === '+' ? newNo++ : (oldNo++, newNo++);
      out.push(`<div class="ln ${cls}"><span class="no">${no}</span><span class="sign">${cls ? sign : ''}</span><span class="src">${html[i] || ' '}</span></div>`);
    });
  });
  return `<div class="code diff">${out.join('')}</div>`;
}

function draftDiffHtml(oldText, newText, lang) {
  const side = (text, cls, sign) =>
    highlightLines(text.replace(/\r/g, ''), lang)
      .map((html) => `<div class="ln ${cls}"><span class="no"></span><span class="sign">${sign}</span><span class="src">${html || ' '}</span></div>`)
      .join('');
  return `<div class="code diff">${oldText ? side(oldText, 'del', '-') : ''}${newText ? side(newText, 'add', '+') : ''}</div>`;
}

// An edit shown inside the file it was made to: each changed place is found,
// selected and retyped in turn.
function editOut(call, label, title, lang) {
  const { structuredPatch: hunks, originalFile: original } = call.result;
  const all = hunks.flatMap((h) => h.lines);
  const added = all.filter((l) => l[0] === '+').length;
  const removed = all.filter((l) => l[0] === '-').length;
  return {
    tone: 'edit',
    label,
    title,
    meta: `+${added} −${removed}`,
    need: needFor(all.length + hunks.length * 4 + 8, 22),
    play: { key: `${call.id}:edit`, create: (body) => new EditPlayer(body, { original, hunks, lang }) },
    html: () => patchHtml(hunks, lang), // if the replay cannot be built
  };
}

const runningMeta = (call) => (now) => (call.state === 'running' || call.state === 'calling' ? fmtDuration(now - call.startedAt) : call.durationMs != null ? fmtDuration(call.durationMs) : '');

function resultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.map((b) => (b && typeof b.text === 'string' ? b.text : JSON.stringify(b))).join('\n');
  if (Array.isArray(result.content)) return resultText(result.content);
  return JSON.stringify(result, null, 1);
}

const DRAW = {
  reply(s, tile) {
    const text = replyTextOf(tile);
    return {
      tone: 'reply',
      label: 'Reply',
      meta: text ? `${text.trim().split(/\s+/).length} words` : '',
      html: `<div class="md">${renderMarkdown(text)}</div>`,
      // a subagent's reply can be a word or two; the main reply always keeps room
      need: needFor(text.length / 70 + linesOf(text), 16, tile.env === 'subreply' ? 0.2 : 0.5, 1.6),
      scroll: s.hasProxy ? 'follow' : 'pass', // without a token stream the text arrives a block at a time
    };
  },

  thinking(s, tile) {
    const text = tile.text || '';
    return {
      tone: 'thinking',
      label: 'Thinking',
      meta: (now) => fmtDuration((tile.endedAt || now) - tile.startedAt),
      html: text ? `<div class="think">${esc(text)}</div>` : '<div class="think quiet">No thinking text was sent for this step.</div>',
      need: text ? needFor(text.length / 80 + linesOf(text), 14, 0.5, 1.4) : 0.15,
      scroll: s.hasProxy ? 'follow' : 'pass',
    };
  },

  prompt(s, tile) {
    const text = truncate(tile.text || '', 1500);
    return {
      tone: 'prompt',
      label: tile.notice ? 'Notice' : 'Prompt',
      html: `<div class="prompt-text">${esc(text)}</div>`,
      need: needFor(text.length / 70 + linesOf(text), 12, 0.35, 1),
    };
  },

  file(s, tile) {
    const call = tile.call;
    const input = call.input || {};
    const path = input.file_path || input.notebook_path || '';
    const lang = langOf(path);
    const title = relPath(path, s.cwd);
    if (call.state === 'failed') {
      return { tone: 'fail', label: call.op, title, meta: 'failed', html: `<pre class="out err">${esc(call.error)}</pre>`, need: 0.5 };
    }
    if (call.op === 'read') {
      const file = call.result?.file;
      if (!file || typeof file.content !== 'string') {
        const range = input.offset != null ? `from line ${input.offset}` : '';
        return { tone: 'read', label: 'Read', title, meta: range, html: '<div class="pending">reading…</div>', need: 0.5 };
      }
      const start = file.startLine || 1;
      const count = file.numLines || linesOf(file.content);
      const whole = file.totalLines && count >= file.totalLines;
      return {
        tone: 'read',
        label: 'Read',
        title,
        meta: whole ? `${count} lines` : `lines ${start}–${start + count - 1} of ${file.totalLines || '?'}`,
        html: codeHtml(file.content, lang, start, false),
        need: needFor(count, 24),
      };
    }
    const hunks = call.result?.structuredPatch;
    const patched = Array.isArray(hunks) && hunks.length > 0;
    if (call.op === 'write') {
      // Written over a file that was already there: shown as edits to that file.
      if (patched && typeof call.result.originalFile === 'string') return editOut(call, 'Rewritten', title, lang);
      const content = input.content || '';
      const writing = call.state === 'calling';
      const created = call.result?.type === 'create';
      const out = {
        tone: 'create',
        label: writing ? 'Writing' : created ? 'New file' : call.result ? 'Rewritten' : 'Write',
        title,
        meta: `${linesOf(content)} lines`,
        need: needFor(linesOf(content), 24),
      };
      // Seen being written by the model, it has been typed out once already and
      // stays as it is. Arriving whole, it is typed out here.
      if (writing || call.streamed) return { ...out, html: codeHtml(content, lang, 1, writing), scroll: writing ? 'follow' : 'pass' };
      return { ...out, play: { key: `${call.id}:write`, create: (body) => new WritePlayer(body, { content, lang }) }, html: () => codeHtml(content, lang, 1, false) };
    }
    // edit
    if (patched) return editOut(call, 'Edit', title, lang);
    const oldText = input.old_string || '';
    const newText = input.new_string || '';
    return {
      tone: 'edit',
      label: call.state === 'calling' ? 'Editing' : 'Edit',
      title,
      html: draftDiffHtml(oldText, newText, lang),
      need: needFor(linesOf(oldText) + linesOf(newText), 22),
      scroll: call.state === 'calling' ? 'follow' : 'pass',
    };
  },

  shell(s, tile) {
    const call = tile.call;
    const command = commandOf(call);
    const kind = { read: 'reads', search: 'searches', write: 'changes files', run: 'runs' }[shellKindOf(call)];
    let output = call.live;
    if (!output && call.result) {
      const err = String(call.result.stderr || '').replace(/\n?Shell cwd was reset to .*$/m, '');
      output = [call.result.stdout, err].filter(Boolean).join('\n');
    }
    if (!output && call.error) output = call.error;
    const exit = /^Exit code (\d+)/.exec(call.error || '');
    if (exit && output === call.error) output = output.replace(/^Exit code \d+\n?/, '');
    output = output.replace(/\r/g, '');
    const failed = call.state === 'failed';
    const meta = runningMeta(call);
    return {
      tone: failed ? 'fail' : 'shell',
      label: `Shell · ${kind}`,
      title: call.input?.description || '',
      meta: (now) => [failed ? (exit ? `exit ${exit[1]}` : 'failed') : '', meta(now)].filter(Boolean).join(' · '),
      need: needFor(linesOf(command) + linesOf(output) + 1, 18),
      play: {
        key: `${call.id}:shell`,
        create: (body) => new ShellPlayer(body),
        command,
        output,
        typedLive: !!call.streamed, // the model was seen writing the command
        running: call.state === 'running' || call.state === 'calling',
      },
      html: () => `<div class="cmd"><span class="ps">$</span> ${esc(command)}</div>` + (output ? `<pre class="out">${esc(output)}</pre>` : ''),
    };
  },

  search(s, tile) {
    const call = tile.call;
    const input = call.input || {};
    const r = call.result;
    const query = input.pattern ?? input.query ?? input.path ?? '';
    let body = '';
    let count = '';
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      const files = Array.isArray(r.filenames) ? r.filenames.map((f) => relPath(f, s.cwd)) : [];
      body = r.content || files.join('\n');
      if (r.numLines != null && r.content) count = `${r.numLines} lines`;
      else if (files.length || r.numFiles != null) count = `${r.numFiles ?? files.length} files`;
    } else if (r) body = resultText(r);
    if (call.state === 'failed') body = call.error;
    const where = [input.path && relPath(input.path, s.cwd), input.glob, input.type && `type ${input.type}`].filter(Boolean).join('  ');
    return {
      tone: call.state === 'failed' ? 'fail' : 'search',
      label: call.name,
      title: String(query),
      meta: count || runningMeta(call),
      html: (where ? `<div class="where">in ${esc(where)}</div>` : '') + (body ? `<pre class="out">${esc(truncate(body, LIMITS.outputChars))}</pre>` : call.state === 'done' ? '<div class="pending">no matches</div>' : '<div class="pending">searching…</div>'),
      need: needFor(linesOf(body) + 2, 18, 0.4, 1.4),
    };
  },

  agent(s, tile) {
    const call = tile.call;
    const input = call.input || {};
    const summary = call.summary || (call.result && !call.result.isAsync ? resultText(call.result) : '');
    const done = call.state === 'done';
    return {
      tone: call.state === 'failed' ? 'fail' : 'agent',
      label: 'Subagent',
      title: input.description || input.subagent_type || '',
      meta: (now) => (done ? 'finished' : `running ${fmtDuration(now - call.startedAt)}`),
      html:
        (input.prompt ? `<div class="ask">${esc(truncate(input.prompt, 500))}</div>` : '') +
        (summary ? `<div class="md">${renderMarkdown(truncate(summary, 4000))}</div>` : call.state === 'failed' ? `<pre class="out err">${esc(call.error)}</pre>` : ''),
      need: needFor(linesOf(summary) + summary.length / 70 + 3, 16, 0.45, 1.3),
    };
  },

  tool(s, tile) {
    const call = tile.call;
    const input = Object.entries(call.input || {})
      .map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span> ${esc(truncate(typeof v === 'string' ? v : JSON.stringify(v), 300))}</div>`)
      .join('');
    const result = call.state === 'failed' ? call.error : resultText(call.result);
    return {
      tone: call.state === 'failed' ? 'fail' : 'tool',
      label: toolLabel(call.name),
      meta: runningMeta(call),
      html: input + (result ? `<pre class="out">${esc(truncate(result, 2000))}</pre>` : ''),
      need: needFor(Object.keys(call.input || {}).length + linesOf(result) + 1, 16, 0.35, 1.1),
    };
  },
};
