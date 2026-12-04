// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
// One program answers all 10 instances in a single run, inside a 60 second wall
// budget, deterministically: it never reads the clock, and every search limit is
// counted in line solves, so two runs write the same bytes.
//
// Method: exact line solving (forward/backward placement DP to a fixed point),
// full probing (each unknown cell tried both ways; a value that contradicts is
// ruled out), and depth-first search with single-cell lookahead on the most
// constrained line. A global work budget is shared across the set, so the
// small puzzles cost almost nothing and the rest flows to the large ones.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// One wall of work for the whole set, counted in line solves. Kept well under
// the 60 second wall: a line solve costs ~25 microseconds, so a million of
// them is ~25 seconds on this machine, with headroom for a slower grader.
const GLOBAL_WORK = 800000;

type Puzzle = { width: number; height: number; rows: number[][]; cols: number[][] };
type Counter = { work: number; budget: number };
type Ws = {
  preF: Int32Array; preE: Int32Array;
  fwd: Uint8Array; bwd: Uint8Array; diff: Int32Array;
  line: Int8Array; out: Int8Array;
};

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const parts = lines[0].split(' ');
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

function gridText(puzzle: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

function makeWs(maxLen: number, maxBlocks: number): Ws {
  return {
    preF: new Int32Array(maxLen + 1),
    preE: new Int32Array(maxLen + 1),
    fwd: new Uint8Array((maxBlocks + 1) * (maxLen + 1)),
    bwd: new Uint8Array((maxBlocks + 1) * (maxLen + 2)),
    diff: new Int32Array(maxLen + 1),
    line: new Int8Array(maxLen),
    out: new Int8Array(maxLen),
  };
}

// Solve one line exactly: `cells` (length L, 0/1/2) against `clue`.
// Writes the forced value of every cell into `out`. True when at least one
// placement fits, false on contradiction.
function solveLine(cells: Int8Array, clue: number[], out: Int8Array, ws: Ws): boolean {
  const L = cells.length;
  const k = clue.length;
  const preF = ws.preF;
  const preE = ws.preE;
  const fwd = ws.fwd;
  const bwd = ws.bwd;
  const diff = ws.diff;
  preF[0] = 0;
  preE[0] = 0;
  for (let i = 0; i < L; i++) {
    preF[i + 1] = preF[i] + (cells[i] === FILLED ? 1 : 0);
    preE[i + 1] = preE[i] + (cells[i] === EMPTY ? 1 : 0);
  }
  const noFill = (a: number, b: number): boolean => preF[b] - preF[a] === 0;
  const noEmpty = (a: number, b: number): boolean => preE[b] - preE[a] === 0;
  const stride = L + 1;
  const bstride = L + 2;
  // Boundary cells the recurrences read but never write: no block fits in an
  // empty range, and an empty range holds no forced filled cell.
  for (let j = 0; j <= k; j++) {
    fwd[j * stride] = j === 0 ? 1 : 0;
    bwd[j * bstride + L] = j === k ? 1 : 0;
    bwd[j * bstride + L + 1] = j === k ? 1 : 0;
  }
  // fwd[j][i]: blocks 0..j-1 fit inside cells [0, i).
  for (let i = 0; i <= L; i++) fwd[i] = noFill(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * stride;
    const prev = (j - 1) * stride;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && cells[i - 1] !== FILLED;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) ok = fwd[s] === 1;
        else ok = s >= 1 && cells[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * stride + L] !== 1) return false;
  // bwd[j][i]: blocks j..k-1 fit inside cells [i, L).
  for (let i = 0; i <= L; i++) bwd[k * bstride + i] = noFill(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * bstride;
    const next = (j + 1) * bstride;
    for (let i = L - 1; i >= 0; i--) {
      let ok = cells[i] !== FILLED && bwd[base + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * bstride + e] === 1;
        else ok = e < L && cells[e] !== FILLED && bwd[next + e + 1] === 1;
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  // A cell can stay empty when some split of the blocks leaves it out.
  // A cell can be filled when some block placement covers it: mark the
  // covered spans with a difference array, then sweep once.
  for (let i = 0; i <= L; i++) diff[i] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0
        ? fwd[s] === 1
        : s >= 1 && cells[s - 1] !== FILLED && fwd[j * stride + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1
        ? bwd[k * bstride + e] === 1
        : e < L && cells[e] !== FILLED && bwd[(j + 1) * bstride + e + 1] === 1;
      if (!right) continue;
      diff[s]++;
      diff[e]--;
    }
  }
  let cover = 0;
  for (let c = 0; c < L; c++) {
    cover += diff[c];
    const canFill = cover > 0;
    let canEmpty = false;
    if (cells[c] !== FILLED) {
      for (let j = 0; j <= k; j++) {
        if (fwd[j * stride + c] === 1 && bwd[j * bstride + c + 1] === 1) { canEmpty = true; break; }
      }
    }
    if (!canFill && !canEmpty) return false;
    out[c] = canFill && canEmpty ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

function lineClue(cells: Int8Array): number[] {
  const out: number[] = [];
  let run = 0;
  for (const c of cells) {
    if (c === FILLED) run++;
    else if (run > 0) { out.push(run); run = 0; }
  }
  if (run > 0) out.push(run);
  return out;
}

function verify(puzzle: Puzzle, grid: Int8Array): boolean {
  const W = puzzle.width;
  const H = puzzle.height;
  const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), puzzle.rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = new Int8Array(H);
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!same(lineClue(col), puzzle.cols[x])) return false;
  }
  return true;
}

// Line solving to a fixed point on `grid` (changed in place). Returns
// 'solved' | 'stuck' | 'contradiction'. Stops at the work budget with 'stuck'.
function propagate(puzzle: Puzzle, grid: Int8Array, ws: Ws, counter: Counter, dirtyRows?: Uint8Array, dirtyCols?: Uint8Array): string {
  const W = puzzle.width;
  const H = puzzle.height;
  const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
  const line = ws.line;
  const out = ws.out;
  for (let more = true; more;) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) { line[x] = grid[y * W + x]; if (line[x] === UNKNOWN) unk++; }
      if (unk === 0) continue;
      counter.work++;
      if (counter.work > counter.budget) return 'stuck';
      if (!solveLine(line.subarray(0, W), puzzle.rows[y], out, ws)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (out[x] !== line[x]) { grid[y * W + x] = out[x]; colDirty[x] = 1; more = true; }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) { line[y] = grid[y * W + x]; if (line[y] === UNKNOWN) unk++; }
      if (unk === 0) continue;
      counter.work++;
      if (counter.work > counter.budget) return 'stuck';
      if (!solveLine(line.subarray(0, H), puzzle.cols[x], out, ws)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (out[y] !== line[y]) { grid[y * W + x] = out[y]; rowDirty[y] = 1; more = true; }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

// The unknown cell to branch on: the first unknown cell of the line with the
// fewest unknown cells (rows first, then columns, lowest index wins).
function branchCell(puzzle: Puzzle, grid: Int8Array): number {
  const W = puzzle.width;
  const H = puzzle.height;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
    }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
    }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  return best;
}

function countKnown(grid: Int8Array): number {
  let n = 0;
  for (const c of grid) if (c !== UNKNOWN) n++;
  return n;
}

// Line solving with one cell set, on a copy: the copy and its status.
function trial(puzzle: Puzzle, grid: Int8Array, cell: number, value: number, ws: Ws, counter: Counter): { grid: Int8Array; status: string } {
  const g = grid.slice();
  g[cell] = value;
  const W = puzzle.width;
  const H = puzzle.height;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  dr[Math.floor(cell / W)] = 1;
  dc[cell % W] = 1;
  const st = propagate(puzzle, g, ws, counter, dr, dc);
  return { grid: g, status: st };
}

// Probing: every unknown cell tried filled and empty; a value that
// contradicts is ruled out, and the cells both trials agree on are set.
// Repeats until a full pass moves nothing.
function probe(puzzle: Puzzle, grid: Int8Array, ws: Ws, counter: Counter): string {
  let st = propagate(puzzle, grid, ws, counter);
  if (st !== 'stuck') return st;
  for (let moved = true; moved;) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (counter.work > counter.budget) return 'stuck';
      const a = trial(puzzle, grid, cell, FILLED, ws, counter);
      if (a.status === 'solved') { grid.set(a.grid); return 'solved'; }
      const b = trial(puzzle, grid, cell, EMPTY, ws, counter);
      if (b.status === 'solved') { grid.set(b.grid); return 'solved'; }
      if (counter.work > counter.budget) return 'stuck';
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') { grid.set(b.grid); changed = true; }
      else if (b.status === 'contradiction') { grid.set(a.grid); changed = true; }
      else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) { grid[i] = a.grid[i]; changed = true; }
        }
        if (changed) {
          const s2 = propagate(puzzle, grid, ws, counter);
          if (s2 !== 'stuck') return s2;
        }
      }
      if (changed) moved = true;
    }
  }
  return 'stuck';
}

// Depth-first search: probe to a fixed point, then branch on one cell with
// single-cell lookahead (the trial that forces more cells is tried first).
// Returns the solved grid, or null when the budget runs out.
function dfs(puzzle: Puzzle, grid: Int8Array, ws: Ws, counter: Counter): Int8Array | null {
  if (counter.work > counter.budget) return null;
  const st = probe(puzzle, grid, ws, counter);
  if (st === 'contradiction') return null;
  if (st === 'solved') return grid;
  if (counter.work > counter.budget) return null;
  const cell = branchCell(puzzle, grid);
  if (cell < 0) return null;
  const a = trial(puzzle, grid, cell, FILLED, ws, counter);
  if (a.status === 'solved') return a.grid;
  if (a.status === 'contradiction') { grid[cell] = EMPTY; return dfs(puzzle, grid, ws, counter); }
  const b = trial(puzzle, grid, cell, EMPTY, ws, counter);
  if (b.status === 'solved') return b.grid;
  if (b.status === 'contradiction') { grid[cell] = FILLED; return dfs(puzzle, grid, ws, counter); }
  if (counter.work > counter.budget) return null;
  const ka = countKnown(a.grid);
  const kb = countKnown(b.grid);
  const first = ka >= kb ? a : b;
  const second = ka >= kb ? b : a;
  const s1 = dfs(puzzle, first.grid, ws, counter);
  if (s1) return s1;
  if (counter.work > counter.budget) return null;
  return dfs(puzzle, second.grid, ws, counter);
}

function perPuzzleCap(puzzle: Puzzle, remaining: number): number {
  const size = Math.max(puzzle.width, puzzle.height);
  const cap = size <= 30 ? 30000 : size <= 50 ? 150000 : 300000;
  return Math.min(cap, remaining);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ws = makeWs(128, 64);
let remaining = GLOBAL_WORK;
for (const id of readdirSync(I).sort()) {
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const counter: Counter = { work: 0, budget: perPuzzleCap(puzzle, remaining) };
  const grid = new Int8Array(puzzle.width * puzzle.height);
  const sol = dfs(puzzle, grid, ws, counter);
  remaining -= counter.work;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, sol ?? grid));
}
