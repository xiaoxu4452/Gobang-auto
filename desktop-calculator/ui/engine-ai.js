/*
 * engine-ai.js —— 练习器引擎 Worker
 * ★★ 2026-10-19（用户：「回归整个版本（4.36 Trainer）的调用引擎的方式」）：
 *   整体回退到 4.36 基准的调用语义，不再叠加后来的改动：
 *   - 自含解析（不用 engine-core.js 委托）；
 *   - boot SHOW_DETAIL 3（与 4.36 逐字相同）；
 *   - 独占主道 turnMs≥2000 时 PONDERING 1 + 10s 看门狗（与 4.36 相同）；
 *   - 发批前只清 outBuf，**不 STOP、不静默等待、无纪元闸门、无跨车道 GATE**；
 *   - done 判据 = 批内 best 行 || __final || REJECT（等待上限 +8s 宽限）；
 *   - eval 原样透传（行棋方视角），换算/翻号一律不做 —— 4.36 就是这么做的。
 */
'use strict';
var SIZE = 15;
var GB_NO_WASM = true;
var AI_BASE = (function () {
  try { return new URL('/ai/', self.location.origin).href; } catch (e) { return '/ai/'; }
})();
var NATIVE = { probed: false, ok: false, variant: '', cpus: 0, memMB: 0 };

function probeNative() {
  if (NATIVE.probed) return Promise.resolve(NATIVE.ok);
  NATIVE.probed = true;
  return fetch('/engine/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
    NATIVE.ok = !!(j && j.available);
    NATIVE.variant = (j && j.variant) || '';
    NATIVE.cpus = (j && j.cpus) | 0;
    NATIVE.memMB = (j && j.memMB) | 0;
    return NATIVE.ok;
  }).catch(function () { return false; });
}

var RELAY = false; var relaySeq = 0;
function relayPost(op, lane, cmds) {
  self.postMessage({ type: '__host', payload: { type: 'engine', op: op, lane: lane.name, cmds: cmds || [], id: ++relaySeq } });
}
function nativeCmd(lane, body) {
  if (RELAY) { relayPost('cmd', lane, String(body).split('\n')); return; }
  try {
    fetch('/engine/cmd?lane=' + encodeURIComponent(lane.name), { method: 'POST', body: body }).catch(function () {});
  } catch (e) {}
}
function makeNativeEngine(lane) {
  var since = 0, dead = false, inflight = 0, ensureTries = 0, everDead = false;
  function feed(lines, alive) {
    for (var i = 0; i < lines.length; i++) {
      if (lane.captureLine) {
        try { if (lane.captureLine(lines[i]) === true) continue; } catch (e) {}
      }
      lane.outBuf += lines[i] + '\n';
    }
    if (alive === true) everDead = true;
    if (alive === false && everDead && ensureTries < 3) {
      ensureTries++; since = 0;
      if (RELAY) relayPost('ensure', lane, []);
      else {
        try {
          fetch('/engine/ensure?lane=' + encodeURIComponent(lane.name), { method: 'POST', body: '' }).catch(function () {});
        } catch (e) {}
      }
    }
  }
  function pump() {
    if (dead || RELAY) return;
    if (inflight > 0) { setTimeout(pump, 6); return; }
    inflight++;
    fetch('/engine/out?lane=' + encodeURIComponent(lane.name) + '&since=' + since, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { inflight--; since = j.seq; feed(j.lines || [], j.alive); setTimeout(pump, 15); })
      .catch(function () { inflight--; setTimeout(pump, 250); });
  }
  pump();
  return {
    sendCommand: function (c) { if (!dead) nativeCmd(lane, c); },
    terminate: function () { dead = true; },
    __native: true, __feed: feed
  };
}
function makeLane(name) {
  return { name: name, engine: null, outBuf: '', captureLine: null, liveState: null, ready: false, waiters: [], tail: Promise.resolve(), bootOk: false };
}
var LANES = { main: makeLane('main'), sub: makeLane('sub'), fwd: makeLane('fwd') };
function pickLane(name) { return name === 'sub' ? LANES.sub : name === 'fwd' ? LANES.fwd : LANES.main; }

var CFG = { threads: 0, hashKB: 0 };
function hardwareThreads() {
  if (NATIVE.ok && NATIVE.cpus > 0) return NATIVE.cpus;
  var n = (navigator.hardwareConcurrency || 4) | 0;
  return Math.max(2, n || 4);
}
function totalMemKB() {
  if (NATIVE.ok && NATIVE.memMB > 0) return NATIVE.memMB * 1024;
  var gb = (navigator.deviceMemory || 8) | 0;
  if (gb < 2) gb = 2;
  return gb * 1024 * 1024;
}
function fullCoreThreads() {
  var n = hardwareThreads();
  return CFG.threads > 0 ? Math.max(2, Math.min(CFG.threads, n)) : Math.max(2, n);
}
var HASH_FLOOR_KB = 65536;
var hashOwner = 'main';
var HASH_CLAIM_MIN_MS = 2000;
function hashBudgetKB() {
  var cap = NATIVE.ok ? 6291456 : 2097152;
  var div = NATIVE.ok ? 4 : 3;
  if (CFG.hashKB > 0) return Math.max(65536, Math.min(cap, CFG.hashKB));
  return Math.max(262144, Math.min(cap, Math.floor(totalMemKB() / div)));
}
function claimHash(lane) {
  var cmds = [];
  var want = hashBudgetKB();
  hashOwner = lane.name;
  if (lane.curHashKB !== want) { lane.curHashKB = want; cmds.push('INFO HASH_SIZE ' + want); }
  var all = [LANES.main, LANES.sub, LANES.fwd];
  for (var i = 0; i < all.length; i++) {
    var l = all[i];
    if (l === lane || !l.engine || !l.bootOk) continue;
    if (l.curHashKB === HASH_FLOOR_KB) continue;
    if (l.liveState && l.liveState.searching) continue;
    l.curHashKB = HASH_FLOOR_KB;
    try { l.engine.sendCommand('INFO HASH_SIZE ' + HASH_FLOOR_KB); } catch (e) {}
  }
  return cmds;
}
function applyHashBudget() {
  var want = hashBudgetKB();
  var all = [LANES.main, LANES.sub, LANES.fwd];
  for (var i = 0; i < all.length; i++) {
    var l = all[i];
    if (!l.engine || !l.bootOk) continue;
    var kb = l.name === hashOwner ? want : HASH_FLOOR_KB;
    if (l.curHashKB === kb) continue;
    l.curHashKB = kb;
    try { l.engine.sendCommand('INFO HASH_SIZE ' + kb); } catch (e) {}
  }
}
function laneSpecs() {
  var hw = hardwareThreads();
  var main = CFG.threads > 0 ? Math.max(2, Math.min(CFG.threads, hw)) : Math.max(2, hw - 1);
  var sub = Math.min(2, Math.max(1, main - 2));
  var mainT = Math.max(1, main - sub);
  var fwd = 1;
  var fwdT = Math.max(1, sub - 1);
  return [
    { lane: LANES.main, threads: mainT, hashKB: hashBudgetKB() },
    { lane: LANES.sub, threads: fwd, hashKB: HASH_FLOOR_KB },
    { lane: LANES.fwd, threads: fwdT, hashKB: HASH_FLOOR_KB }
  ];
}

function parseK(v) {
  v = String(v).trim();
  var m = v.match(/^([\d.]+)\s*([kKmM])?$/);
  if (!m) return 0;
  var n = parseFloat(m[1]);
  if (m[2] === 'k' || m[2] === 'K') return Math.round(n * 1e3);
  if (m[2] === 'm' || m[2] === 'M') return Math.round(n * 1e6);
  return Math.round(n);
}
function parseForbidLine(line) {
  var s = String(line || '');
  var m = s.match(/^\s*FORBID\b(.*)$/i);
  if (!m) return null;
  var body = m[1].trim();
  if (!body || body === '.') return [];
  var digits = body.replace(/\.\s*$/, '').replace(/\s+/g, '').replace(/[^0-9]/g, '');
  var out = [];
  for (var i = 0; i + 4 <= digits.length; i += 4) {
    var x = parseInt(digits.slice(i, i + 2), 10);
    var y = parseInt(digits.slice(i + 2, i + 4), 10);
    if (Number.isNaN(x) || Number.isNaN(y)) continue;
    if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) continue;
    out.push([x, SIZE - 1 - y]);
  }
  return out;
}
function parseLine(line, pvs) {
  if (!line || !line.trim()) return;
  var sp = line.indexOf(' ');
  if (sp === -1) {
    var bare = line.trim();
    var bm = bare.match(/\d+,\d+/g);
    if (bm && bm.length) {
      var p = bm[0].split(',').map(Number);
      pvs.__final = [p[0], SIZE - 1 - p[1]];
    }
    return;
  }
  var head = line.substring(0, sp);
  var rest = line.substring(sp + 1);
  if (head === 'INFO') {
    var sp2 = rest.indexOf(' ');
    var key = sp2 === -1 ? rest : rest.substring(0, sp2);
    var val = sp2 === -1 ? '' : rest.substring(sp2 + 1);
    if (key === 'PV') {
      if (val !== 'DONE') { pvs.__cur = +val; if (!pvs[pvs.__cur]) pvs[pvs.__cur] = {}; }
    } else if (key === 'NUMPV') pvs.__numpv = +val;
    else if (key === 'TOTALTIME') pvs.__totaltime = +val;
    else if (key === 'TOTALNODES') pvs.__totalnodes = +val;
    else if (key === 'SPEED') pvs.__speed = +val;
    else if (pvs.__cur >= 0 && pvs[pvs.__cur]) {
      if (key === 'DEPTH') pvs[pvs.__cur].depth = +val;
      else if (key === 'SELDEPTH') pvs[pvs.__cur].seldepth = +val;
      else if (key === 'NODES') pvs[pvs.__cur].nodes = +val;
      else if (key === 'EVAL') pvs[pvs.__cur].eval = val;
      else if (key === 'WINRATE') pvs[pvs.__cur].winrate = parseFloat(val);
      else if (key === 'BESTLINE') pvs[pvs.__cur].bestline = (val.match(/\d+,\d+/g) || []).map(function (t) {
        var a = t.split(',').map(Number); return [a[0], SIZE - 1 - a[1]];
      });
    }
  } else if (head === 'FORBID') {
    var fl = parseForbidLine(line);
    if (fl && fl.length) {
      if (!pvs.__forbid) pvs.__forbid = [];
      for (var f = 0; f < fl.length; f++) pvs.__forbid.push(fl[f]);
    }
  } else if (head === 'MESSAGE') {
    if (rest.startsWith('REALTIME')) {
      var parts = rest.split(' ');
      if (parts.length >= 3 && rest.startsWith('REALTIME BEST')) {
        var rc = parts[2].split(',').map(Number);
        if (rc.length === 2) pvs.__best = [rc[0], SIZE - 1 - rc[1]];
      }
    } else {
      var mpv = rest.match(/^\((\d+)\)\s+([^\s|]+)\s*\|\s*(\d+)(?:-(\d+))?\s*\|\s*(.*)$/);
      if (mpv) {
        var idx = +mpv[1] - 1;
        pvs.__cur = idx;
        if (!pvs[idx]) pvs[idx] = {};
        var pv = pvs[idx];
        pv.eval = mpv[2];
        pv.depth = +mpv[3];
        if (mpv[4]) pv.seldepth = +mpv[4];
        var bl = [];
        var toks = mpv[5].trim().split(/\s+/);
        for (var k = 0; k < toks.length; k++) {
          var mc = toks[k].match(/^([A-Za-z])(\d+)$/);
          if (mc) bl.push([mc[1].toUpperCase().charCodeAt(0) - 65, +mc[2] - 1]);
        }
        pv.bestline = bl;
      } else {
        var ms = rest.match(/^Depth\s+(\d+)(?:-(\d+))?\s*\|\s*Eval\s+([^\s|]+)\s*\|\s*Time\s+[\d.]+\s*ms\s*\|\s*(.+)$/);
        if (ms) {
          var bl2 = [];
          var toks2 = ms[4].trim().split(/\s+/);
          for (var t2 = 0; t2 < toks2.length; t2++) {
            var mc2 = toks2[t2].match(/^([A-Za-z])(\d+)$/);
            if (mc2) bl2.push([mc2[1].toUpperCase().charCodeAt(0) - 65, +mc2[2] - 1]);
          }
          if (bl2.length) {
            if (!pvs[0]) pvs[0] = {};
            var nd = +ms[1];
            if (!pvs[0].bestline || !pvs[0].bestline.length || (pvs[0].depth || 0) <= nd) {
              pvs[0].bestline = bl2;
              pvs[0].eval = ms[3];
              pvs[0].depth = nd;
              if (ms[2]) pvs[0].seldepth = +ms[2];
            }
          }
        }
        var lsp = rest.match(/^Speed\s+([\d.]+[kKmM]?)\s*\|\s*Depth\s+(\d+)(?:-(\d+))?\s*\|\s*Eval\s+([^\s|]+)\s*\|\s*Node\s+([\d.]+[kKmM]?)\s*\|\s*Time\s+[\d.]+\s*ms/i);
        if (lsp) {
          pvs.__speed = parseK(lsp[1]);
          pvs.__totalnodes = parseK(lsp[5]);
          if (pvs[0] && !pvs[0].eval) pvs[0].eval = lsp[4];
          if (pvs[0] && !pvs[0].depth) pvs[0].depth = +lsp[2];
        }
      }
    }
  } else if (head === 'best') {
    var bv = rest.split(/\s+/).map(Number);
    if (bv.length >= 2) pvs.__best = [bv[0], SIZE - 1 - bv[1]];
  } else if (/^\d+,\d+$/.test(head) && /^\d+,\d+$/.test(rest)) {
    var fy = head.split(',').map(Number);
    pvs.__final = [fy[0], SIZE - 1 - fy[1]];
  }
}
function countStones(board) {
  var n = 0;
  for (var y = 0; y < SIZE; y++) for (var x = 0; x < SIZE; x++) if (board[y][x] !== 0) n++;
  return n;
}
function toEngineMoveList(board, moveList, side) {
  var bl = [], wh = [];
  for (var y = 0; y < SIZE; y++) for (var x = 0; x < SIZE; x++) {
    if (board[y][x] === 1) bl.push([x, y]);
    else if (board[y][x] === 2) wh.push([x, y]);
  }
  var hasML = Array.isArray(moveList) && moveList.length > 0;
  var seen = {};
  var pick = function (color) {
    if (!hasML) return null;
    for (var i = 0; i < moveList.length; i++) {
      var p = moveList[i];
      if (p && typeof p.x === 'number' && typeof p.y === 'number' && board[p.y] && board[p.y][p.x] === color) {
        var k = p.x + ',' + p.y;
        if (!seen[k]) { seen[k] = true; return [p.x, p.y]; }
      }
    }
    return null;
  };
  var bq = bl.slice(), wq = wh.slice();
  var order = [];
  var mx = Math.max(bq.length, wq.length);
  for (var d = 0; d < mx; d++) {
    if (d < bq.length) order.push(1);
    if (d < wq.length) order.push(2);
  }
  var out = [];
  for (var i2 = 0; i2 < order.length; i2++) {
    var c = order[i2];
    var pt = hasML ? pick(c) : null;
    if (!pt) pt = (c === 1) ? bq.shift() : wq.shift();
    else {
      var q = (c === 1) ? bq : wq;
      for (var j = 0; j < q.length; j++) if (q[j][0] === pt[0] && q[j][1] === pt[1]) { q.splice(j, 1); break; }
    }
    if (!pt) continue;
    out.push([pt[0], SIZE - 1 - pt[1], c]);
  }
  return applySideToMove(out, side);
}
function applySideToMove(out, side) {
  if (side !== 1 && side !== 2) return out;
  if (!out.length) return out;
  var other = 3 - side;
  if (out[out.length - 1][2] === other) return out;
  var idx = -1;
  for (var i = out.length - 1; i >= 1; i--) { if (out[i][2] === other) { idx = i; break; } }
  if (idx < 0) return out;
  var mv = out.splice(idx, 1)[0];
  out.push(mv);
  return out;
}
function laneSerial(lane, fn) {
  var p = lane.tail.then(fn, fn);
  lane.tail = p.catch(function () {});
  return p;
}
function sendLaneCmds(lane, cmds) {
  if (!cmds.length) return;
  if (lane.engine && lane.engine.__native) lane.engine.sendCommand(cmds.join('\n'));
  else for (var i = 0; i < cmds.length; i++) lane.engine.sendCommand(cmds[i]);
}
function whenBootReady(lane) {
  if (lane.ready) return Promise.resolve();
  return new Promise(function (res) { lane.waiters.push(res); });
}
function releaseLane(lane) {
  lane.ready = true;
  var ws = lane.waiters;
  lane.waiters = [];
  for (var i = 0; i < ws.length; i++) { try { ws[i](); } catch (e) {} }
}

function waitForMove(lane, budgetMs, wantTopN, liveId, tag) {
  return new Promise(function (resolve, reject) {
    var deadline = Date.now() + Math.max(1000, budgetMs) + 8000;
    var pvs = { __cur: -1 };
    var lastLive = 0;
    lane.watching = true;
    function postLive(searching) {
      if (liveId == null) return;
      self.postMessage({
        type: 'live', id: liveId, lane: lane.name, tag: tag || '', searching: !!searching,
        t0: lane.liveState && lane.liveState.t0 || Date.now(),
        cid: lane.liveState && lane.liveState.cid || '',
        speed: pvs.__speed || 0, nodes: pvs.__totalnodes || 0,
        depth: pvs[0] && pvs[0].depth || 0, eval: pvs[0] && pvs[0].eval || '',
        best: pvs.__best || null, pvs: lane.liveState && lane.liveState.pvs || []
      });
    }
    var timer = setInterval(function () {
      var raw = lane.outBuf; lane.outBuf = '';
      var ls = raw.split('\n');
      for (var i = 0; i < ls.length; i++) parseLine(ls[i], pvs);
      if (lane.liveState && lane.liveState.searching) {
        var c = { searching: true, t0: lane.liveState.t0, cid: lane.liveState.cid, best: pvs.__best || null, speed: pvs.__speed || 0, nodes: pvs.__totalnodes || 0, pvs: [] };
        var nn = Math.max(1, Math.min(8, wantTopN || 8));
        var seen = {};
        for (var p = 0; p < nn; p++) {
          var pv = pvs[p];
          var head = pv && pv.bestline && pv.bestline[0];
          if (pv && head) {
            var key = head[0] + ',' + head[1];
            if (seen[key]) continue;
            seen[key] = 1;
            c.pvs.push({ x: head[0], y: head[1], eval: pv.eval || '', depth: pv.depth || 0, speed: pvs.__speed || 0, nodes: pvs.__totalnodes || pv.nodes || 0, line: (pv.bestline || []).slice(0, 16) });
          }
        }
        lane.liveState = c;
        var now = Date.now();
        if (liveId != null && now - lastLive >= 140) { lastLive = now; postLive(true); }
      }
      var cands = [];
      var seen2 = {};
      for (var ci = 0; ci < wantTopN; ci++) {
        var pv2 = pvs[ci];
        var head2 = pv2 && pv2.bestline && pv2.bestline[0];
        if (pv2 && head2) {
          var key2 = head2[0] + ',' + head2[1];
          if (seen2[key2]) continue;
          seen2[key2] = 1;
          cands.push({ x: head2[0], y: head2[1], winrate: pv2.winrate !== undefined && pv2.winrate > 0 ? pv2.winrate : .5, eval: pv2.eval || '', depth: pv2.depth || 0, speed: pvs.__speed || 0, nodes: pvs.__totalnodes || pv2.nodes || 0, line: (pv2.bestline || []).slice(0, 16) });
        }
      }
      var bm = raw.match(/\bbest\s+(\d+)\s+(\d+)/);
      var best = (bm ? [+bm[1], SIZE - 1 - +bm[2]] : null) || pvs.__final || pvs.__best;
      var done = !!bm || !!pvs.__final || /^\s*REJECT\s*$/m.test(raw);
      if (done) {
        clearInterval(timer);
        lane.watching = false;
        if (lane.liveState) lane.liveState.searching = false;
        postLive(false);
        if (!best && cands.length) best = [cands[0].x, cands[0].y];
        if (best && best.length === 2) {
          var at = -1;
          for (var w = 0; w < cands.length; w++) if (cands[w].x === best[0] && cands[w].y === best[1]) { at = w; break; }
          if (at > 0) cands.unshift(cands.splice(at, 1)[0]);
          else if (at < 0) cands.unshift({ x: best[0], y: best[1], winrate: .5, eval: cands[0] && cands[0].eval || '', depth: cands[0] && cands[0].depth || 0, speed: pvs.__speed || 0, nodes: pvs.__totalnodes || 0, line: [] });
        } else if (!cands.length && best && best.length === 2) {
          cands.push({ x: best[0], y: best[1], winrate: .5, eval: '', depth: 0, speed: pvs.__speed || 0, nodes: pvs.__totalnodes || 0, line: [] });
        }
        resolve({ candidates: cands, best: best });
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        lane.watching = false;
        if (lane.liveState) lane.liveState.searching = false;
        postLive(false);
        if (best || cands.length) {
          if (!best) best = [cands[0].x, cands[0].y];
          resolve({ candidates: cands, best: best, timeout: true });
        } else reject(new Error('Engine did not return a move within time limit'));
      }
    }, 60);
  });
}

function armForbidCapture(lane) {
  var out = [];
  var closed = false, seen = false;
  var iv = null, to = null, closeTo = null, done = null;
  function finish() {
    if (closed) return;
    closed = true;
    lane.captureLine = null;
    if (iv) clearInterval(iv);
    if (to) clearTimeout(to);
    if (closeTo) clearTimeout(closeTo);
    if (done) done(out);
  }
  lane.captureLine = function (line) {
    var fl = parseForbidLine(line);
    if (fl === null) return false;
    seen = true;
    for (var i = 0; i < fl.length; i++) out.push(fl[i]);
    return true;
  };
  iv = setInterval(function () { if (seen && !closeTo) closeTo = setTimeout(finish, 25); }, 5);
  to = setTimeout(finish, 900);
  return { promise: new Promise(function (res) { done = res; }) };
}

var PONDER_IDLE_MS = 10000;
function armPonderWatchdog(lane) {
  if (lane.ponderTmr) clearTimeout(lane.ponderTmr);
  lane.ponderTmr = setTimeout(function () {
    lane.ponderTmr = null;
    if (lane.engine && lane.bootOk) {
      try { lane.engine.sendCommand('INFO PONDERING 0'); } catch (e) {}
    }
  }, PONDER_IDLE_MS);
}

function doAnalyze(body, lane) {
  var board = body.board;
  if (!Array.isArray(board) || board.length !== SIZE) return Promise.reject(new Error('board must be 15x15'));
  return whenBootReady(lane).then(function () {
    var matchMs = Math.max(1000, Math.min(30000 * 1000, body.matchMs || 6000000));
    var turnMs = Math.max(500, Math.min(6000 * 1000, body.turnMs || 7000));
    var used = Math.max(0, Math.min(matchMs - 1, body.timeUsedMs || 0));
    var left = Math.max(1, matchMs - used);
    var topN = Math.max(1, Math.min(8, body.topN || 3));
    var nbest = topN;
    var rule = [0, 1, 2, 5].indexOf(body.rule) >= 0 ? body.rule : 0;
    var side = body.side === 1 || body.side === 2 ? body.side : 0;
    var t0 = Date.now();
    lane.liveState = { searching: true, t0: t0, cid: body.cid || '', best: null, speed: 0, nodes: 0, pvs: [] };
    var moves = toEngineMoveList(board, body.moveList, side);
    var boardCmd = 'YXBOARD';
    for (var i = 0; i < moves.length; i++) boardCmd += ' ' + moves[i].join(',');
    boardCmd += ' DONE';
    lane.outBuf = '';
    var pre = [];
    var wantT = body.exclusive ? fullCoreThreads() : (lane.bootThreads || 0);
    if (wantT > 0 && lane.curThreads !== wantT) { lane.curThreads = wantT; pre.push('INFO THREAD_NUM ' + wantT); }
    var ponder = body.exclusive && lane.name === 'main' && turnMs >= 2000 && !body.noPonder;
    if (ponder) { pre.push('INFO PONDERING 1'); armPonderWatchdog(lane); }
    else if (lane.ponderTmr) { clearTimeout(lane.ponderTmr); lane.ponderTmr = null; pre.push('INFO PONDERING 0'); }
    if (body.cid !== 'warmup' && (body.exclusive || turnMs >= HASH_CLAIM_MIN_MS)) pre = pre.concat(claimHash(lane));
    var cmds = pre.concat(['INFO RULE ' + rule, 'INFO TIMEOUT_TURN ' + turnMs, 'INFO TIMEOUT_MATCH ' + matchMs, 'INFO TIME_LEFT ' + left, boardCmd]);
    var forbidGrab = null;
    if (rule === 2 || rule === 4) { cmds.push('YXSHOWFORBID'); forbidGrab = armForbidCapture(lane); }
    cmds.push('YXNBEST ' + nbest);
    var forbidP = forbidGrab ? forbidGrab.promise : Promise.resolve([]);
    sendLaneCmds(lane, cmds);
    return forbidP.catch(function () { return []; }).then(function (fl) {
      return waitForMove(lane, Math.min(left, turnMs + 1500), nbest, body.liveId, body.tag).then(function (r) {
        r.elapsed = Date.now() - t0;
        r.rule = rule;
        r.matchMs = matchMs;
        r.turnMs = turnMs;
        r.forbid = fl || [];
        return r;
      });
    });
  });
}

function createLaneEngine(lane) {
  if (NATIVE.ok) { lane.engine = makeNativeEngine(lane); return Promise.resolve(lane.engine); }
  return Promise.reject(new Error('NO_NATIVE_NO_WASM'));
}
function bootAll() {
  var specs = laneSpecs();
  var ps = [];
  for (var i = 0; i < specs.length; i++) {
    (function (spec) {
      ps.push(createLaneEngine(spec.lane).then(function () {
        return new Promise(function (res) { setTimeout(res, NATIVE.ok ? 60 : 1500); });
      }).then(function () {
        if (!spec.lane.engine) return;
        sendLaneCmds(spec.lane, [
          'START ' + SIZE,
          'INFO THREAD_NUM ' + spec.threads,
          'INFO CAUTION_FACTOR 3',
          'INFO STRENGTH 100',
          'INFO SHOW_DETAIL 3',
          'INFO PONDERING 0',
          'INFO SWAPABLE 0',
          'INFO HASH_SIZE ' + spec.hashKB
        ]);
        spec.lane.bootThreads = spec.threads;
        spec.lane.curThreads = spec.threads;
        spec.lane.curHashKB = spec.hashKB;
        spec.lane.bootOk = true;
        releaseLane(spec.lane);
        laneSerial(spec.lane, function () {
          var empty = [];
          for (var y = 0; y < SIZE; y++) { var row = []; for (var x = 0; x < SIZE; x++) row.push(0); empty.push(row); }
          return doAnalyze({ board: empty, moveList: [], matchMs: 600000, turnMs: 500, timeUsedMs: 0, topN: 1, rule: 0, cid: 'warmup', lane: spec.lane.name, side: 1 }, spec.lane).catch(function () {});
        });
      }, function (err) {
        if (spec.lane === LANES.main) throw err;
      }));
    })(specs[i]);
  }
  return Promise.all(ps);
}

var booted = false;
self.onmessage = function (ev) {
  var d = ev.data || {};
  if (d.type === 'boot') {
    if (booted) return;
    booted = true;
    if (d.threads) CFG.threads = d.threads;
    if (d.hashKB) CFG.hashKB = d.hashKB;
    RELAY = !!d.relay;
    probeNative().then(function () {
      if (NATIVE.ok) self.postMessage({ type: 'native', variant: NATIVE.variant, cpus: NATIVE.cpus, memMB: NATIVE.memMB });
      else throw new Error('NO_NATIVE_NO_WASM');
      return bootAll();
    }).then(function () {
      self.postMessage({ type: 'ready' });
    }, function (err) {
      self.postMessage({ type: 'bootfail', message: String(err && err.message || err) });
    });
  } else if (d.type === 'analyze') {
    var lane = pickLane(d.body && d.body.lane);
    laneSerial(lane, function () { return doAnalyze(d.body, lane); }).then(function (r) {
      self.postMessage({ type: 'done', id: d.id, result: r });
    }, function (err) {
      self.postMessage({ type: 'fail', id: d.id, message: String(err && err.message || err) });
    });
  } else if (d.type === '__relay') {
    var pl = d.payload || {};
    if (pl.type === 'engineOut' && Array.isArray(pl.lanes)) {
      for (var i = 0; i < pl.lanes.length; i++) {
        var lo = pl.lanes[i];
        var ln = pickLane(lo && lo.lane);
        if (ln && ln.engine && ln.engine.__feed) ln.engine.__feed(lo.lines || [], lo.alive);
        else if (ln) {
          var lines = lo.lines || [];
          for (var k = 0; k < lines.length; k++) ln.outBuf += lines[k] + '\n';
        }
      }
    }
  } else if (d.type === 'hash') {
    CFG.hashKB = d.hashKB;
    applyHashBudget();
  }
};
