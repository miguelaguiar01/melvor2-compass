// Spreads a planner's independent pieces (one skill's route, one combat style's route) over helper threads.
// The calling thread takes pieces from the same shared counter, so with no helpers it does them all itself.
// Results don't depend on which thread made them.
// At most 2 helpers: each holds its own copy of the game data (~120 MB), and 2 give most of the gain (routes 5.9 s
// alone, 3.2 s with 2, 2.9 s with 4). None when free memory is under 2 GB. MELVOR_PLANNER_THREADS overrides it
// (0 = no helpers). Helpers close after a minute unused.
const path = require("path");
const os = require("os");
const { Worker, MessageChannel, receiveMessageOnPort } = require("worker_threads");

const CORES = (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 1;
const ENV = process.env.MELVOR_PLANNER_THREADS;
// the app runs 3 planner threads side by side (routes, combat, agility) plus the window: share what's left
const SIZE = ENV != null && ENV !== "" ? Math.max(0, Math.min(8, Number(ENV) | 0)) : Math.max(0, Math.min(2, Math.floor((CORES - 3) / 2)));
const nap = new Int32Array(new SharedArrayBuffer(4));
let helpers = [], idle = null;

function helper(i) {
  if (!helpers[i]) {
    const w = new Worker(path.join(__dirname, "plan-helper.js"));
    w.on("error", () => { if (helpers[i] === w) helpers[i] = null; });
    w.on("exit", () => { if (helpers[i] === w) helpers[i] = null; });
    helpers[i] = w;
  }
  return helpers[i];
}

// run pieces 0..n-1: `kind` + `payload` tell the helpers how to build their own context (plan-helper.js);
// local(i) does piece i on this thread. Returns { results[], errors[], threads, ms[] }. Synchronous (it waits with
// Atomics.wait, which worker threads allow), so the planners stay plain synchronous code.
function runPieces(kind, payload, n, local) { return startPieces(kind, payload, n)(local); }
// the same in two halves: the helpers start at once, this thread joins in (and waits) when it calls the function it gets back
// (aside: pieces this thread only does itself if no helper got to them; the function's .drop() forgets them)
function startPieces(kind, payload, n, aside = false) {
  if (idle) { clearTimeout(idle); idle = null; }
  const counter = new Int32Array(new SharedArrayBuffer(4));
  const roomy = (ENV != null && ENV !== "") || os.freemem() > 2e9;
  const k = roomy ? Math.min(SIZE, Math.max(0, aside ? n : n - 1)) : 0;
  const ports = [];
  for (let h = 0; h < k; h++) {
    try {
      const { port1, port2 } = new MessageChannel();
      helper(h).postMessage({ kind, payload, n, counter: counter.buffer, port: port2 }, [port2]);
      ports.push(port1);
    } catch (e) { /* that helper can't start: this thread picks up the slack */ }
  }
  const rest = () => { idle = setTimeout(() => { for (const w of helpers) try { w?.terminate(); } catch {} helpers = []; }, 60000); idle.unref?.(); };
  const go = (local) => {
  const out = new Array(n), ms = new Array(n).fill(0); let got = 0, last = Date.now();
  const drain = () => {
    for (const p of ports) { let m; while ((m = receiveMessageOnPort(p))) { const r = m.message; if (out[r.i] === undefined) { out[r.i] = r.ok ? { v: r.value } : { err: r.error }; ms[r.i] = r.ms; got++; last = Date.now(); } } }
  };
  const doHere = (i) => { const t = Date.now(); try { out[i] = { v: local(i) }; } catch (e) { out[i] = { err: e }; } ms[i] = Date.now() - t; got++; last = Date.now(); };
  for (;;) { const i = Atomics.add(counter, 0, 1); if (i >= n) break; doHere(i); drain(); }
  // wait for the helpers; if one goes quiet for much longer than any piece took (it crashed mid-piece), do its
  // pieces here: at least 10 s, else 3x the slowest piece so far (a redo gives the same result, only later)
  const quiet = () => Math.max(10000, 3 * Math.max(0, ...ms));
  while (got < n) { drain(); if (got >= n) break; if (Date.now() - last > quiet()) break; Atomics.wait(nap, 0, 0, 2); }
  for (const p of ports) try { p.close(); } catch {}
  for (let i = 0; i < n; i++) if (out[i] === undefined || out[i].err !== undefined) doHere(i); // a helper failed or went quiet: redo it here
  rest();
  // a piece that failed here too comes back as null with its error in errors[i]: the caller decides what to show
  return { results: out.map((o) => (o.err !== undefined ? null : o.v)), errors: out.map((o) => (o.err !== undefined ? String((o.err && o.err.stack) || o.err) : null)), threads: k + 1, ms };
  };
  go.drop = () => { Atomics.add(counter, 0, n); for (const p of ports) try { p.close(); } catch {} rest(); };
  go.helped = k > 0;
  return go;
}

module.exports = { runPieces, startPieces, SIZE, CORES };
