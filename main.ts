import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WHITE = 1, BLACK = 2;

type Puzzle = { id: string, width: number, height: number, clues: number[][] };
type Projection = { count: number, ink: Uint8Array };
type Budget = { nodes: number, work: number };
type Advice = { ranked: number[], color: Uint8Array, refresh: number, level: number };

// A path to (j, u) has laid j complete blocks and spent u optional white cells.
// The position on the line is therefore known at every vertex.
class Line {
  cells: Int32Array;
  blocks: number[];
  start: number[] = [0];
  slack: number;
  mask = 0n;
  cache = new Map<bigint, Projection>();
  inkStep = 0n;
  whiteStep = 0n;
  padding = 1n;
  accept: bigint;

  constructor(cells: Int32Array, blocks: number[]) {
    this.cells = cells;
    this.blocks = blocks;
    for (let j = 0; j < blocks.length; j++) {
      this.start.push(this.start[j] + blocks[j] + Number(j + 1 < blocks.length));
      const end = this.start[j] + blocks[j];
      this.inkStep |= ((1n << BigInt(blocks[j])) - 1n) << BigInt(this.start[j]);
      if (j + 1 < blocks.length) {
        this.whiteStep |= 1n << BigInt(end);
        this.padding |= 1n << BigInt(end + 1);
      }
    }
    this.slack = cells.length - this.start[blocks.length];
    this.accept = 1n << BigInt(this.start[blocks.length]);
    this.padding |= this.accept;
  }

  remember(result: Projection) {
    if (this.cache.size >= 192) this.cache.clear();
    this.cache.set(this.mask, result);
  }
}

class Solver {
  width: number;
  height: number;
  grid: Uint8Array;
  best: Uint8Array;
  bestDepth = 0;
  trail: number[] = [];
  position: Int32Array;
  reason: Int32Array;
  cutoff: Int32Array;
  level: Int32Array;
  decisions: number[] = [];
  conflict = new Set<number>();
  suffix: bigint[] = [];
  clauses: number[][] = [];
  watches: number[][];
  activity: Float64Array;
  bump = 1;
  lines: Line[];
  bits: bigint[][];
  queue: number[] = [];
  queued: Uint8Array;
  nodes = 0;
  work = 0;
  refreshes = 0;
  budget: Budget;
  // Scratch space shared by all the line counts in this puzzle.
  forward: Float64Array;
  backward: Float64Array;
  values: Uint8Array;
  whites: Uint8Array;
  inkMass: Float64Array;
  rates: Float64Array;
  product: Float64Array;
  blankMass: Float64Array;
  rowMessage: Float64Array;
  colMessage: Float64Array;

  constructor(puzzle: Puzzle, budget: Budget) {
    const { width, height, clues } = puzzle;
    this.width = width;
    this.height = height;
    this.budget = budget;
    this.grid = new Uint8Array(width * height);
    this.best = this.grid.slice();
    this.position = new Int32Array(this.grid.length);
    this.reason = new Int32Array(this.grid.length);
    this.cutoff = new Int32Array(this.grid.length);
    this.level = new Int32Array(this.grid.length);
    this.activity = new Float64Array(this.grid.length);
    this.watches = Array.from({ length: 2 * this.grid.length }, () => []);
    this.lines = clues.map((blocks, i) => {
      const row = i < height;
      const cells = Int32Array.from({ length: row ? width : height },
        (_, p) => row ? i * width + p : p * width + i - height);
      return new Line(cells, blocks);
    });
    const size = Math.max(width, height);
    this.bits = [WHITE, BLACK].map(v =>
      Array.from({ length: size }, (_, i) => BigInt(v) << BigInt(2 * i)));
    this.queued = new Uint8Array(this.lines.length);
    const capacity = Math.max(...this.lines.map(l => (l.blocks.length + 1) * (l.slack + 1)));
    this.forward = new Float64Array(capacity);
    this.backward = new Float64Array(capacity);
    this.values = new Uint8Array(size + 1);
    this.whites = new Uint8Array(size + 1);
    this.inkMass = new Float64Array(size + 1);
    this.rates = new Float64Array(capacity);
    this.product = new Float64Array(size + 1);
    this.blankMass = new Float64Array(size + 1);
    this.rowMessage = new Float64Array(this.grid.length);
    this.colMessage = new Float64Array(this.grid.length);
  }

  // Count paths and the ink/blank mass at each position. Unit weights give
  // exact integer counts (under 2^53 at length 70). Incoming odds give estimates.
  countPaths(line: Line, incoming?: Float64Array) {
    const { cells, blocks, start, slack } = line;
    const { forward, backward, values, whites, product, rates, inkMass, blankMass } = this;
    const stride = slack + 1, end = stride * (blocks.length + 1) - 1, n = cells.length;
    product[0] = 1;
    let open = 0;
    for (let p = 0; p < n; p++) {
      const cell = cells[p];
      values[p] = this.grid[cell];
      whites[p + 1] = whites[p] + Number(values[p] === WHITE);
      if (incoming) product[p + 1] = product[p] * (values[p] ? 1 : Math.exp(incoming[cell]));
      if (values[p] === 0) open++;
    }
    if (incoming && !open) return 0;
    this.work += end + n + 1;
    forward.fill(0, 0, end + 1);
    forward[0] = 1;
    for (let j = 0; j <= blocks.length; j++) {
      for (let u = 0; u <= slack; u++) {
        const s = j * stride + u, ways = forward[s];
        if (!ways) continue;
        const p = start[j] + u;
        if (u < slack && values[p] !== BLACK) forward[s + 1] += ways;
        if (j === blocks.length) continue;
        const q = p + blocks[j];
        rates[s] = 0;
        if (whites[q] === whites[p] && (j + 1 === blocks.length || values[q] !== BLACK)) {
          rates[s] = incoming ? product[q] / product[p] : 1;
          forward[s + stride] += rates[s] * ways;
        }
      }
    }
    const count = forward[end];
    if (!count) return 0;
    blankMass.fill(0, 0, n);
    inkMass.fill(0, 0, n);
    for (let j = blocks.length; j >= 0; j--) {
      for (let u = slack; u >= 0; u--) {
        const s = j * stride + u, prefix = forward[s];
        if (!prefix) continue;
        const p = start[j] + u;
        let ways = Number(s === end);
        if (u < slack && values[p] !== BLACK) {
          ways += backward[s + 1];
          blankMass[p] += prefix * backward[s + 1];
        }
        if (j < blocks.length && rates[s]) {
          const suffix = rates[s] * backward[s + stride];
          ways += suffix;
          const mass = prefix * suffix, q = p + blocks[j];
          for (let x = p; x < q; x++) inkMass[x] += mass;
          if (j + 1 < blocks.length) blankMass[q] += mass;
        }
        backward[s] = ways;
      }
    }
    return count;
  }

  message(line: Line, incoming: Float64Array, outgoing: Float64Array) {
    if (!this.countPaths(line, incoming)) return;
    for (let p = 0; p < line.cells.length; p++) {
      if (this.values[p]) continue;
      const cell = line.cells[p];
      // Remove this cell's incoming odds before sending evidence back across it.
      const odds = Math.log(this.inkMass[p] / this.blankMass[p]) - incoming[cell];
      const clipped = Math.max(-9, Math.min(9, odds));
      outgoing[cell] += 0.6 * (clipped - outgoing[cell]);
    }
  }

  beliefs(rounds: number, paired: boolean): Advice {
    this.rowMessage.fill(0);
    this.colMessage.fill(0);
    const stripOdds = paired ? pairedOdds(this, 65) : null;
    for (let step = 0; !paired && step < rounds && this.work < this.budget.work; step++) {
      for (let id = 0; id < this.lines.length; id++) {
        if (id < this.height) this.message(this.lines[id], this.colMessage, this.rowMessage);
        else this.message(this.lines[id], this.rowMessage, this.colMessage);
      }
    }
    const ranked = [], color = new Uint8Array(this.grid.length);
    const strength = new Float64Array(this.grid.length);
    for (let p = 0; p < this.grid.length; p++) {
      if (this.grid[p]) continue;
      const odds = stripOdds ? stripOdds[p] : this.rowMessage[p] + this.colMessage[p];
      strength[p] = Math.abs(odds);
      color[p] = odds > 0 ? BLACK : WHITE;
      ranked.push(p);
    }
    const refresh = Math.floor(ranked.length * 0.56);
    ranked.sort((a, b) => strength[b] - strength[a]);
    return { ranked, color, refresh, level: this.decisions.length };
  }

  project(line: Line): Projection {
    const known = line.cache.get(line.mask);
    if (known) return known;
    const count = this.countPaths(line);
    const ink = new Uint8Array(count ? line.cells.length : 0);
    for (let p = 0; p < ink.length; p++) {
      const mass = this.inkMass[p];
      // Only the two endpoints signify proofs. Interior values guide the search.
      if (mass === count) ink[p] = 255;
      else if (mass > 0) ink[p] = 1 + Math.round(253 * mass / count);
    }
    const result = { count, ink };
    line.remember(result);
    return result;
  }

  toggleMasks(cell: number, value: number) {
    const x = cell % this.width, y = (cell - x) / this.width;
    const bits = this.bits[value - 1];
    this.lines[y].mask ^= bits[x];
    this.lines[this.height + x].mask ^= bits[y];
  }

  put(cell: number, value: number, reason = -1, cutoff = 0) {
    this.toggleMasks(cell, value);
    this.grid[cell] = value;
    this.position[cell] = this.trail.length;
    this.reason[cell] = reason;
    this.cutoff[cell] = cutoff;
    this.level[cell] = this.decisions.length;
    this.trail.push(cell);
  }

  // Extract the fixed cells sufficient for a line contradiction. For an
  // implication, impose its opposite and use only cells known at the time.
  explain(id: number, until: number, target = -1, into = this.conflict) {
    const { cells, inkStep, whiteStep, padding, accept } = this.lines[id];
    const { values, suffix } = this;
    const n = cells.length;
    this.work += 4 * n;
    suffix[n] = accept;
    for (let i = n - 1; i >= 0; i--) {
      const cell = cells[i];
      const v = cell === target ? 3 - this.grid[cell] : this.position[cell] < until ? this.grid[cell] : 0;
      values[i] = v;
      const next = suffix[i + 1], back = next >> 1n;
      const white = (back & whiteStep) | (next & padding), black = back & inkStep;
      suffix[i] = v === BLACK ? black : v === WHITE ? white : black | white;
    }
    // Drop a restriction whenever even the enlarged prefix cannot meet the suffix.
    let prefix = 1n;
    for (let i = 0; i < n && prefix; i++) {
      const white = ((prefix & whiteStep) << 1n) | (prefix & padding);
      const black = (prefix & inkStep) << 1n, both = black | white;
      const v = values[i], cell = cells[i];
      if (v && (cell === target || (both & suffix[i + 1]) !== 0n)) {
        if (cell !== target) into.add(cell);
        prefix = v === BLACK ? black : white;
      } else {
        prefix = both;
      }
    }
  }

  undo(depth: number) {
    while (this.trail.length > depth) {
      const cell = this.trail.pop()!;
      this.toggleMasks(cell, this.grid[cell]);
      this.grid[cell] = 0;
    }
  }

  enqueue(id: number) {
    if (!this.queued[id]) {
      this.queued[id] = 1;
      this.queue.push(id);
    }
  }

  touch(cell: number) {
    this.enqueue(Math.floor(cell / this.width));
    this.enqueue(this.height + cell % this.width);
  }

  // Literal 2 * p denotes white at p, and 2 * p+1 denotes black.
  falseLiteral(cell: number) {
    return 2 * cell + 2 - this.grid[cell];
  }

  checkWatches(cell: number) {
    const dead = this.falseLiteral(cell), list = this.watches[dead];
    let i = 0;
    while (i < list.length) {
      const id = list[i], clause = this.clauses[id];
      this.work += clause.length;
      if (clause[0] === dead) [clause[0], clause[1]] = [clause[1], dead];
      const other = clause[0], p = other >> 1, value = 1 + (other & 1);
      if (this.grid[p] === value) { i++; continue; }
      let k = 2;
      while (k < clause.length) {
        const lit = clause[k], v = this.grid[lit >> 1];
        if (!v || v === 1 + (lit & 1)) break;
        k++;
      }
      if (k < clause.length) {
        clause[1] = clause[k];
        clause[k] = dead;
        this.watches[clause[1]].push(id);
        list[i] = list[list.length - 1];
        list.pop();
      } else if (this.grid[p]) {
        this.conflict.clear();
        for (const lit of clause) this.conflict.add(lit >> 1);
        return false;
      } else {
        this.put(p, value, -2 - id);
        this.touch(p);
        i++;
      }
    }
    return true;
  }

  propagate(guess = -1): boolean {
    this.queue.length = 0;
    this.queued.fill(0);
    if (guess < 0) {
      for (let id = 0; id < this.lines.length; id++) this.enqueue(id);
    } else {
      this.touch(guess);
    }
    let assigned = guess < 0 ? 0 : this.trail.length - 1;
    for (let head = 0; head < this.queue.length || assigned < this.trail.length;) {
      if (this.work >= this.budget.work) return false;
      if (assigned < this.trail.length) {
        if (!this.checkWatches(this.trail[assigned++])) return false;
        continue;
      }
      const id = this.queue[head++], line = this.lines[id];
      this.queued[id] = 0;
      const view = this.project(line);
      if (view.count === 0) {
        this.conflict.clear();
        this.explain(id, this.trail.length);
        return false;
      }
      const before = this.trail.length;
      for (let i = 0; i < line.cells.length; i++) {
        const cell = line.cells[i];
        if (this.grid[cell]) continue;
        const shade = view.ink[i];
        if (shade !== 0 && shade !== 255) continue;
        this.put(cell, shade === 0 ? WHITE : BLACK, id, before);
        this.enqueue(id < this.height ? this.height + i : i);
      }
      // Adding only unanimous cells preserves the entire placement distribution.
      if (this.trail.length !== before) line.remember(view);
    }
    if (this.trail.length > this.bestDepth) {
      this.bestDepth = this.trail.length;
      this.best.set(this.grid);
    }
    return true;
  }

  choose() {
    let pick = -1, fewest = Infinity;
    for (let id = 0; id < this.lines.length; id++) {
      const { count } = this.project(this.lines[id]);
      if (count > 1 && count < fewest) {
        pick = id;
        fewest = count;
      }
    }
    const line = this.lines[pick], primary = this.project(line);
    const row = pick < this.height;
    let cell = -1, value = WHITE, bestRank = -1;
    for (let i = 0; i < line.cells.length; i++) {
      const p = line.cells[i];
      if (this.grid[p]) continue;
      const peer = row ? this.height + i : i;
      const a = primary.ink[i], b = this.project(this.lines[peer]).ink[row ? pick : pick - this.height];
      const rank = Math.min(a, 255 - a) * (256 + Math.abs(2 * b - 255));
      if (rank > bestRank) {
        bestRank = rank;
        cell = p;
        value = a + b >= 255 ? BLACK : WHITE;
      }
    }
    return { cell, value };
  }

  // Resolve implications backwards to one cell at the latest involved level.
  // Its opposite is then forced at the second-highest level of the clause.
  learn(): number {
    const { conflict, level, trail, decisions } = this;
    let top = 0, pending = 0;
    for (const p of conflict) top = Math.max(top, level[p]);
    if (!top) return -1;
    for (const p of conflict) if (level[p] === top) pending++;
    const causes = new Set<number>();
    let i = trail.length, pivot;
    while (true) {
      pivot = trail[--i];
      if (level[pivot] !== top || !conflict.has(pivot)) continue;
      if (--pending === 0) break;
      conflict.delete(pivot);
      causes.clear();
      const source = this.reason[pivot];
      if (source >= 0) this.explain(source, this.cutoff[pivot], pivot, causes);
      else for (const lit of this.clauses[-2 - source]) if ((lit >> 1) !== pivot) causes.add(lit >> 1);
      for (const p of causes) {
        if (level[p] && !conflict.has(p)) {
          conflict.add(p);
          if (level[p] === top) pending++;
        }
      }
    }
    conflict.delete(pivot);
    const value = 3 - this.grid[pivot], clause = [this.falseLiteral(pivot)];
    let keep = 0, second = 1;
    this.activity[pivot] += this.bump;
    for (const p of conflict) {
      if (!level[p]) continue;
      this.activity[p] += this.bump;
      if (level[p] > keep) { keep = level[p]; second = clause.length; }
      clause.push(this.falseLiteral(p));
    }
    this.bump *= 1.04;
    if (this.bump > 1e40) {
      this.bump *= 1e-40;
      for (let p = 0; p < this.activity.length; p++) this.activity[p] *= 1e-40;
    }
    const id = this.clauses.push(clause) - 1;
    if (clause.length > 1) {
      [clause[1], clause[second]] = [clause[second], clause[1]];
      this.watches[clause[0]].push(id);
      this.watches[clause[1]].push(id);
    }
    this.undo(decisions[keep]);
    decisions.length = keep;
    this.put(pivot, value, -2 - id);
    return pivot;
  }

  search(paired = false) {
    const models: Advice[] = [];
    let consistent = true;
    while (this.nodes < this.budget.nodes && this.work < this.budget.work) {
      if (!consistent) {
        const pivot = this.learn();
        if (pivot < 0) return;
        while (models.length && models[models.length - 1].level > this.decisions.length) models.pop();
        consistent = this.propagate(pivot);
        continue;
      }
      const open = this.grid.length - this.trail.length;
      if (!open) return;
      let advice = models.at(-1);
      if (open > 100 && (!advice || open <= advice.refresh) && this.refreshes < 14) {
        this.refreshes++;
        advice = this.beliefs(advice ? 24 : 60, paired && !advice);
        models.push(advice);
      }
      let cell = -1, value = WHITE;
      if (advice) {
        let high = this.bump * 0.25;
        if (this.clauses.length) {
          for (const p of advice.ranked) {
            if (!this.grid[p] && this.activity[p] > high) {
              high = this.activity[p];
              cell = p;
            }
          }
        }
        if (cell < 0 && open > 80) cell = advice.ranked.find(p => !this.grid[p])!;
        if (cell >= 0) value = advice.color[cell];
      }
      if (cell < 0) ({ cell, value } = this.choose());
      this.decisions.push(this.trail.length);
      this.nodes++;
      this.put(cell, value);
      consistent = this.propagate(cell);
    }
  }
}

// Progress through the mandatory ink cells and separators of one clue.
// A transition returns the number of optional blank cells it consumes.
class RunMachine {
  blank: Int8Array;
  ink: Int8Array;
  slack: number;

  constructor(blocks: number[], length: number) {
    const last = blocks.reduce((sum, v) => sum + v, 0) + Math.max(0, blocks.length - 1);
    this.slack = length - last;
    this.blank = new Int8Array(last + 1).fill(-1);
    this.ink = new Int8Array(last + 1).fill(-1);
    let s = 0;
    for (let j = 0; j < blocks.length; j++) {
      this.blank[s] = 1;
      for (let k = 0; k < blocks[j]; k++) this.ink[s++] = 0;
      if (j + 1 < blocks.length) this.blank[s++] = 0;
    }
    this.blank[s] = 1;
  }

  advance(position: number, extra: number, ink: number) {
    const state = position - extra;
    if (state < 0 || state >= this.blank.length) return -1;
    const spend = ink ? this.ink[state] : this.blank[state];
    return spend < 0 || extra + spend > this.slack ? -1 : extra + spend;
  }
}

// Each symbol encodes one coloring of two vertically adjacent cells.
class PairChain {
  tiles: number[];
  states: number;
  edges: Uint32Array;
  offsets: Int32Array;

  constructor(tiles: number[], states: number, next: (p: number, s: number, symbol: number) => number) {
    this.tiles = tiles;
    this.states = states;
    const edges = [], offsets = [];
    for (let p = 0; p < tiles.length; p++) {
      for (let symbol = 0; symbol < 4; symbol++) {
        offsets.push(edges.length);
        for (let from = 0; from < states; from++) {
          const to = next(p, from, symbol);
          if (to >= 0) edges.push((to << 16) | from);
        }
      }
    }
    offsets.push(edges.length);
    this.edges = Uint32Array.from(edges);
    this.offsets = Int32Array.from(offsets);
  }

  update(input: Float64Array, output: Float64Array, forward: Float64Array,
         left: Float64Array, right: Float64Array, mass: Float64Array, fixed: Uint8Array) {
    const { tiles, states, edges, offsets } = this;
    forward.fill(0, 0, (tiles.length + 1) * states);
    forward[0] = 1;
    for (let p = 0; p < tiles.length; p++) {
      const base = p * states, tile = tiles[p];
      for (let symbol = 0; symbol < 4; symbol++) {
        if (!(fixed[tile] & (1 << symbol))) continue;
        const w = input[tile * 4 + symbol], at = p * 4 + symbol;
        for (let e = offsets[at]; e < offsets[at + 1]; e++) {
          const arc = edges[e];
          forward[base + states + (arc >>> 16)] += w * forward[base + (arc & 65535)];
        }
      }
    }
    right.fill(0, 0, states);
    right[states - 1] = 1;
    for (let p = tiles.length - 1; p >= 0; p--) {
      left.fill(0, 0, states);
      const base = p * states, tile = tiles[p];
      let high = 0;
      for (let symbol = 0; symbol < 4; symbol++) {
        let sum = 0;
        if (fixed[tile] & (1 << symbol)) {
          const w = input[tile * 4 + symbol], at = p * 4 + symbol;
          for (let e = offsets[at]; e < offsets[at + 1]; e++) {
            const arc = edges[e], tail = right[arc >>> 16], from = arc & 65535;
            left[from] += w * tail;
            sum += tail * forward[base + from];
          }
        }
        mass[symbol] = sum;
        high = Math.max(high, sum);
      }
      for (let symbol = 0; symbol < 4; symbol++) {
        const i = tile * 4 + symbol, target = Math.max(0.00012, mass[symbol] / high);
        output[i] = Math.pow(output[i], 0.35) * Math.pow(target, 0.65);
      }
      [left, right] = [right, left];
    }
  }
}

function pairedOdds(solver: Solver, rounds: number) {
  const { width, height, lines, grid } = solver;
  const bands = Math.ceil(height / 2), length = 2 * bands;
  const chains: PairChain[] = [];
  for (let pair = 0; pair < bands; pair++) {
    const a = new RunMachine(lines[2 * pair].blocks, width);
    const b = new RunMachine(2 * pair + 1 < height ? lines[2 * pair + 1].blocks : [], width);
    const tiles = Array.from({ length: width }, (_, x) => pair * width + x);
    const stride = b.slack + 1;
    chains.push(new PairChain(tiles, (a.slack + 1) * stride, (p, s, v) => {
      const aNext = a.advance(p, Math.floor(s / stride), v & 1);
      if (aNext < 0) return -1;
      const bNext = b.advance(p, s % stride, v >> 1);
      return bNext < 0 ? -1 : aNext * stride + bNext;
    }));
  }
  for (let x = 0; x < width; x++) {
    const c = new RunMachine(lines[height + x].blocks, length);
    const tiles = Array.from({ length: bands }, (_, i) => i * width + x);
    chains.push(new PairChain(tiles, c.slack + 1, (p, s, v) => {
      const mid = c.advance(2 * p, s, v & 1);
      return mid < 0 ? -1 : c.advance(2 * p + 1, mid, v >> 1);
    }));
  }
  const fixed = new Uint8Array(bands * width);
  for (let t = 0; t < fixed.length; t++) {
    const cell = t + Math.floor(t / width) * width;
    const a = grid[cell], b = cell + width < grid.length ? grid[cell + width] : WHITE;
    for (let v = 0; v < 4; v++) {
      if ((!a || a === 1 + (v & 1)) && (!b || b === 1 + (v >> 1))) fixed[t] |= 1 << v;
    }
  }
  const row = new Float64Array(4 * fixed.length).fill(1), col = row.slice();
  const states = Math.max(...chains.map(c => c.states));
  const forward = new Float64Array(Math.max(...chains.map(c => (c.tiles.length + 1) * c.states)));
  const left = new Float64Array(states), right = left.slice(), mass = new Float64Array(4);
  const cost = Math.ceil(chains.reduce((sum, chain) => sum + chain.edges.length, 0) / 5);
  for (let i = 0; i < rounds && solver.work + cost <= solver.budget.work; i++) {
    for (let k = 0; k < chains.length; k++) {
      const [input, output] = k < bands ? [col, row] : [row, col];
      chains[k].update(input, output, forward, left, right, mass, fixed);
    }
    solver.work += cost;
  }
  const odds = new Float64Array(grid.length);
  for (let t = 0; t < fixed.length; t++) {
    const p = t + Math.floor(t / width) * width;
    for (let v = 0; v < 4; v++) mass[v] = row[4 * t + v] * col[4 * t + v];
    odds[p] = Math.log((mass[1] + mass[3]) / (mass[0] + mass[2]));
    if (p + width < grid.length) odds[p + width] = Math.log((mass[2] + mass[3]) / (mass[0] + mass[1]));
  }
  return odds;
}

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const puzzles: Puzzle[] = [];
for (let i = 1; i <= 10; i++) {
  const id = 'i' + String(i).padStart(3, '0');
  const text = readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8').trimEnd();
  const [header, ...body] = text.split(/\r?\n/);
  const [width, height] = header.trim().split(/\s+/).map(Number);
  const clues = body.map(line => line.trim().split(/\s+/).map(Number).filter(n => n > 0));
  puzzles.push({ id, width, height, clues });
}

const area = (p: Puzzle) => p.width * p.height;
puzzles.sort((a, b) => area(a) - area(b));
const remaining = { nodes: 32_000, work: 140_000_000 };
const pending: Puzzle[] = [];
const bestDepth = new Map<string, number>();

function attempt(puzzle: Puzzle, budget: Budget, paired: boolean) {
  const solver = new Solver(puzzle, budget);
  if (solver.propagate()) solver.search(paired);
  remaining.nodes -= solver.nodes;
  remaining.work -= solver.work;
  if (solver.bestDepth > (bestDepth.get(puzzle.id) ?? -1)) {
    bestDepth.set(puzzle.id, solver.bestDepth);
    const rows = [];
    for (let offset = 0; offset < solver.best.length; offset += puzzle.width) {
      let row = '';
      for (let x = 0; x < puzzle.width; x++) row += solver.best[offset + x] === BLACK ? '#' : '.';
      rows.push(row);
    }
    const dir = join(outputDir, puzzle.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'solution.txt'), rows.join('\n') + '\n');
  }
  return solver.bestDepth === solver.grid.length;
}

function pass(batch: Puzzle[], paired: boolean) {
  let outstanding = batch.reduce((sum, p) => sum + area(p), 0);
  for (const puzzle of batch) {
    const size = area(puzzle), share = size / outstanding;
    const budget = {
      nodes: Math.floor(remaining.nodes * share),
      work: Math.floor(remaining.work * share),
    };
    if (!paired) budget.work = Math.min(budget.work, 3_500_000 + 9_000 * size);
    if (!attempt(puzzle, budget, paired) && !paired) pending.push(puzzle);
    outstanding -= size;
  }
}

pass(puzzles, false);
pass(pending, true);
