// Renders the profile README art from the live GitHub contribution calendar: a snake that eats
// every active square, grows as it eats and shimmers in diffusion noise with each bite, above the
// telemetry meter from robinbinu.github.io, stepping in time with the snake.
//
// Usage: GITHUB_TOKEN=... node scripts/render.mjs [user]   (writes dist/snake.svg, dist/snake-light.svg)
//        CALENDAR=path/to/calendar.json node scripts/render.mjs   (render from a saved API response)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const USER = process.argv[2] ?? "Robinbinu";
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

// Geometry: GitHub's 53 × 7 calendar, square cells.
const CELL = 12, GAP = 3, STEP = CELL + GAP, PAD = 16;
const COLS = 53, ROWS = 7;
const BOARD_W = COLS * STEP - GAP, BOARD_H = ROWS * STEP - GAP;
const METER_TOP = PAD + BOARD_H + 22, METER_H = 40, METER_PAD = 16;
const WIDTH = BOARD_W + PAD * 2, HEIGHT = METER_TOP + METER_PAD + METER_H + 8;

const TICK = 0.04; // seconds per snake move; everything else steps on this beat
// Colour lives only in motion: the target's strobe and the finale sweep cycle this retro palette,
// while the board stays in quiet greys and orange belongs to the snake.
const PALETTE = ["#ff4d79", "#a78bfa", "#4d9bff", "#00e0b0", "#3ddc84", "#fff36b"];
const START_LEN = 3;
// After the last bite the snake fades and a diffusion sweep crosses the board left to right,
// refilling each day as it passes, before the hunt starts again. Length in ticks.
const FINALE = 92;
// Digestion: a bite is eaten at once, but the body grows by at most one square every DIGEST moves,
// so a run of squares on a straight line adds length steadily instead of all at once.
const DIGEST = 4;
const LEVEL = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

const themes = {
  dark: {
    file: "snake.svg",
    dots: ["#161b22", "#2d333b", "#444c56", "#636e7b", "#8b949e"],
    accent: "#ff6b1a",
    bar: "#80858e",
    line: "#1d2025",
    text: "#ff6b1a",
  },
  light: {
    file: "snake-light.svg",
    dots: ["#ebedf0", "#d0d7de", "#afb8c1", "#8c959f", "#6e7781"],
    accent: "#ff6b1a",
    bar: "#8c959f",
    line: "#d0d7de",
    text: "#e8590c",
  },
};

// Deterministic pseudo-random so the same calendar always draws the same picture.
function rand(n) {
  const t = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return t - Math.floor(t);
}

async function calendar() {
  if (process.env.CALENDAR) return JSON.parse(readFileSync(process.env.CALENDAR, "utf8"));
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required (or CALENDAR=path to a saved response)");
  const query = `query($login:String!){user(login:$login){contributionsCollection{contributionCalendar{totalContributions weeks{contributionDays{date contributionCount contributionLevel weekday}}}}}}`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables: { login: USER } }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(`GitHub GraphQL: ${JSON.stringify(json.errors)}`);
  return json;
}

const data = (await calendar()).data.user.contributionsCollection.contributionCalendar;
const days = data.weeks.flatMap((w, x) => w.contributionDays.map((d) => ({ x, y: d.weekday, level: LEVEL[d.contributionLevel] ?? 0 })));
if (data.weeks.length > COLS) throw new Error(`calendar has ${data.weeks.length} weeks, expected at most ${COLS}`);

// ---- Simulation -------------------------------------------------------------------------------
// A few squares blink at a time and the snake hunts one of them, routing around its own body and
// treating every other (grey) square as a wall. Some blinking squares are secretly bombs: reaching
// one sets off an explosion that costs the snake part of its length. If no clean route exists it
// pushes through grey squares, and after eating one it takes a random turn before re-planning.
// It never overlaps itself and always keeps an empty square between its head and its tail.
const key = (x, y) => `${x},${y}`;
const food = new Map(days.filter((d) => d.level > 0).map((d) => [key(d.x, d.y), d]));
const inside = (x, y) => x >= 0 && y >= 0 && x < COLS && y < ROWS;
const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const BLINKING = 3; // squares blinking at once
const BOMB_RATE = 0.2; // chance a newly blinking square is a bomb
const SHRINK = 0.3; // share of its length a bomb takes from the snake

// Seeded by the calendar's last day, so the hunt changes daily but each day renders identically.
const daySeed = Number(data.weeks.at(-1).contributionDays.at(-1).date.replaceAll("-", "")) % 100000;

// Breadth-first search from the head. `blocked(k, step)` says whether cell k is closed to the head
// when it would arrive there on move `step`.
function search(start, isGoal, blocked) {
  const prev = new Map([[key(...start), null]]);
  let frontier = [start];
  for (let step = 1; frontier.length; step++) {
    const next = [];
    for (const [x, y] of frontier)
      for (const [dx, dy] of NEIGHBOURS) {
        const nx = x + dx, ny = y + dy, k = key(nx, ny);
        if (!inside(nx, ny) || prev.has(k) || blocked(k, step)) continue;
        prev.set(k, [x, y]);
        if (isGoal(k, step)) {
          const route = [];
          for (let c = [nx, ny]; key(...c) !== key(...start); c = prev.get(key(...c))) route.unshift(c);
          return route;
        }
        next.push([nx, ny]);
      }
    frontier = next;
  }
  return null;
}

// The head never touches the tail: once the snake is longer than its starting size there is always
// at least one empty square between them.
const gapOk = (b) => b.length <= START_LEN || Math.abs(b.at(-1)[0] - b[0][0]) + Math.abs(b.at(-1)[1] - b[0][1]) >= 2;

// Replays moves exactly. Squares eaten join a digestion backlog; the tail holds still (the body
// grows) only when a backlog square is digested, otherwise it advances. A bomb cuts SHRINK of the
// body off the tail (never below the starting size, and never so far that the gap closes). Null if
// the head would hit the body or close the gap to the tail.
function replay(state, moves, meals, bombs) {
  const b = state.body.slice(), eaten = [], booms = new Map(), lengths = []; // booms: bomb key -> cells blown off
  let { pending, since } = state;
  for (const cell of moves) {
    const k = key(...cell), fresh = meals.has(k) && !eaten.includes(k);
    const boom = fresh && bombs.has(k);
    if (fresh) eaten.push(k);
    if (fresh && !boom) pending++;
    const grows = pending > 0 && since >= DIGEST - 1;
    const occupied = new Set((grows ? b : b.slice(1)).map((c) => key(...c)));
    if (occupied.has(k)) return null;
    b.push(cell);
    if (grows) pending--, (since = 0);
    else b.shift(), since++;
    if (boom) {
      let cut = Math.min(Math.max(2, Math.floor(b.length * SHRINK)), b.length - START_LEN);
      while (cut > 0 && !gapOk(b.slice(cut))) cut--;
      booms.set(k, b.splice(0, Math.max(0, cut)));
    }
    if (!gapOk(b)) return null;
    lengths.push(b.length);
  }
  return { body: b, eaten, booms, pending, since, lengths };
}

// Survival test: can the head reach a square of its current body after that square has been
// vacated, at least LAG moves behind the tail? If so the snake can always live by following its
// own trail without ever touching its tail, so the position is safe.
const LAG = 2;
function escapes(body) {
  const order = new Map(body.map((c, j) => [key(...c), j]));
  const near = nearTail(body);
  return !!search(
    body.at(-1),
    (k, step) => order.has(k) && step >= order.get(k) + LAG && !near(k, step),
    (k, step) => (order.has(k) && step < order.get(k) + LAG) || near(k, step),
  );
}

// Whether cell k would sit on or beside the tail after `step` moves (assuming no growth, the tail
// is then at body[step]). Planning around this keeps routes from closing the head-tail gap.
function nearTail(body) {
  return (k, step) => {
    if (body.length + 1 <= START_LEN || step >= body.length) return false;
    const [tx, ty] = body[step], [x, y] = k.split(",").map(Number);
    return Math.abs(x - tx) + Math.abs(y - ty) < 2;
  };
}

// Free squares reachable from the head, used to pick the roomiest move when stalling.
function room(body) {
  const walls = new Set(body.map((c) => key(...c)));
  let n = 0;
  search(body.at(-1), () => false, (k) => walls.has(k) || (n++, false));
  return n;
}

const tickOf = (i) => i - (START_LEN - 1); // path index -> tick at which the head is there

// One hunt from a given seed. A random hunt can box itself in before the board is clear, so
// several seeds are tried and the first run that eats every square is kept (else the best).
function hunt(seed) {
  const random = () => rand(seed++);
  const shuffled = (list) => list.map((v) => [random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  let state = { body: [[0, 3], [1, 3], [2, 3]], pending: 0, since: 0 }; // body runs tail to head
  const path = state.body.slice(); // head positions; the first START_LEN form the starting body
  const lengths = [START_LEN]; // body length per tick
  const eatenAt = new Map(); // square key -> tick it was eaten or exploded
  const explosions = []; // { tick, k, lost: tail cells blown off }
  const remaining = new Set(food.keys());
  // Squares under the starting body vanish at once but do not grow the snake.
  const underStart = new Set();
  for (const c of state.body) if (remaining.delete(key(...c))) eatenAt.set(key(...c), 0), underStart.add(key(...c));

  // Blinking squares: BLINKING slots, refilled with random remaining squares; some are bombs.
  const slots = new Array(BLINKING).fill(null), bombs = new Set();
  const refill = () => {
    for (let i = 0; i < BLINKING; i++) {
      if (slots[i] && remaining.has(slots[i])) continue;
      const free = [...remaining].filter((k) => !slots.includes(k));
      slots[i] = free.length ? free[Math.floor(random() * free.length)] : null;
      if (slots[i] && random() < BOMB_RATE) bombs.add(slots[i]);
    }
  };
  refill();
  const slotsAt = [slots.slice()]; // blinking squares per tick

  let target = slots[0], stall = 0, stalls = 0, randomTurn = false;
  // Hunt until every square is gone, then keep moving until the backlog is digested.
  while ((remaining.size || state.pending) && stall < 400) {
    const body = state.body, head = body.at(-1);
    const order = new Map(body.map((c, j) => [key(...c), j]));
    const near = nearTail(body);
    // A body segment j (0 = tail) has moved on by the time the head makes move j + 1.
    const bodyBlocked = (k, step) => (order.has(k) && order.get(k) >= step) || near(k, step);
    const blinking = new Set(slots.filter(Boolean));
    const grey = (k) => remaining.has(k) && !blinking.has(k);
    let committed = null;

    if (randomTurn) {
      // After eating a grey square: a random turn, preferring to turn rather than go straight.
      const [hx, hy] = head, [px, py] = body.at(-2) ?? head;
      const turns = shuffled(NEIGHBOURS.filter(([dx, dy]) => dx !== hx - px || dy !== hy - py));
      for (const [dx, dy] of turns) {
        const cell = [hx + dx, hy + dy];
        if (!inside(...cell)) continue;
        const after = replay(state, [cell], remaining, bombs);
        if (after && escapes(after.body)) {
          committed = { route: [cell], after };
          break;
        }
      }
      randomTurn = false;
    }

    if (!committed) {
      const goals = [target, ...shuffled([...blinking].filter((k) => k !== target))].filter((k) => k && remaining.has(k));
      // First choice: a clean route that touches nothing but the goal.
      for (const goal of goals) {
        const route = search(head, (k) => k === goal, (k, step) => bodyBlocked(k, step) || (remaining.has(k) && k !== goal));
        const after = route && replay(state, route, remaining, bombs);
        if (after && escapes(after.body)) {
          committed = { route, after };
          target = goal;
          break;
        }
      }
      // No clean route: push through grey squares, stopping at the first one eaten.
      if (!committed)
        for (const goal of goals) {
          let route = search(head, (k) => k === goal, (k, step) => bodyBlocked(k, step) || (blinking.has(k) && k !== goal));
          if (!route) continue;
          const firstGrey = route.findIndex((c) => grey(key(...c)));
          if (firstGrey >= 0) route = route.slice(0, firstGrey + 1);
          const after = replay(state, route, remaining, bombs);
          if (after && escapes(after.body)) {
            committed = { route, after };
            target = goal;
            randomTurn = firstGrey >= 0;
            break;
          }
        }
    }

    if (!committed) {
      // Stall: take the safe move that keeps the most room, then try again.
      let best = null;
      for (const [dx, dy] of NEIGHBOURS) {
        const cell = [head[0] + dx, head[1] + dy];
        if (!inside(...cell)) continue;
        const after = replay(state, [cell], remaining, bombs);
        if (!after) continue;
        const safe = escapes(after.body), space = room(after.body);
        if (!best || (safe && !best.safe) || (safe === best.safe && space > best.space)) best = { route: [cell], after, safe, space };
      }
      if (!best) break; // boxed in: the run ends here
      committed = best;
      stall++, stalls++;
    } else stall = 0;

    for (const cell of committed.route) {
      path.push(cell);
      const k = key(...cell), tick = tickOf(path.length - 1);
      if (committed.after.eaten.includes(k) && remaining.delete(k)) {
        eatenAt.set(k, tick);
        if (committed.after.booms.has(k)) explosions.push({ tick, k, lost: committed.after.booms.get(k) });
        refill();
      }
      slotsAt.push(slots.slice());
    }
    lengths.push(...committed.after.lengths);
    state = committed.after;
    if (!remaining.has(target)) target = slots.find(Boolean) ?? null;
  }
  return { path, eatenAt, underStart, explosions, stalls, lengths, slotsAt, uneaten: remaining.size, undigested: state.pending };
}

// Prefer runs that eat everything, then runs that finish digesting it.
const shortfall = (r) => r.uneaten * 1000 + r.undigested;
let run;
for (let attempt = 0; attempt < 40; attempt++) {
  const r = hunt(daySeed + attempt * 7919);
  if (!run || shortfall(r) < shortfall(run)) run = r;
  if (!shortfall(run)) break;
}
const { path, eatenAt, underStart, explosions, stalls, lengths, slotsAt, uneaten } = run;

const T = tickOf(path.length - 1) + 1; // ticks of movement
const TOTAL = T + FINALE;
// Tick at which the finale sweep reaches a cell: a left-to-right front with some jitter.
const sweepAt = (x, y) => T + 6 + Math.round(x * 1.1 + rand(x * 31 + y * 17 + 9) * 6);
const DUR = `${(TOTAL * TICK).toFixed(2)}s`;
const pct = (t) => `${((Math.max(0, t) / TOTAL) * 100).toFixed(3)}%`;

// Length per tick comes straight from the simulation (digestion and explosions included). Real
// bites drive the shimmer; the eaten readout counts every square gone, bombs included.
const bombed = new Set(explosions.map((e) => e.k));
const gone = [...eatenAt].filter(([k]) => !underStart.has(k));
const bites = gone.filter(([k]) => !bombed.has(k)).map(([, t]) => t).sort((a, b) => a - b);
const goneTicks = gone.map(([, t]) => t).sort((a, b) => a - b);
const lengthAt = [], eatenAtTick = [];
for (let t = 0, g = 0; t < TOTAL; t++) {
  while (g < goneTicks.length && goneTicks[g] <= t) g++;
  lengthAt.push(lengths[Math.min(t, lengths.length - 1)]);
  eatenAtTick.push(g);
}
const eatenCountAt = (t) => eatenAtTick[t];

// Self-check: at every tick the body occupies distinct cells and the head keeps its gap to the tail.
for (let t = 0; t < T; t++) {
  const headIdx = t + START_LEN - 1;
  const seg = path.slice(Math.max(0, headIdx - lengthAt[t] + 1), headIdx + 1);
  const cells = seg.map((c) => key(...c));
  if (new Set(cells).size !== cells.length) throw new Error(`snake overlaps itself at tick ${t}`);
  if (!gapOk(seg)) throw new Error(`head touches tail at tick ${t}`);
}

// Shimmer strength per tick for two noise layers: each bite sets off a short, decaying flicker,
// stepping like the hero graph's diffusion intro.
const FLICKER_A = [1, 0.15, 0.8, 0.1, 0.45, 0, 0.2, 0];
const FLICKER_B = [0.2, 1, 0.1, 0.65, 0, 0.3, 0, 0];
const shimmerA = new Array(TOTAL).fill(0), shimmerB = new Array(TOTAL).fill(0);
for (const b of bites)
  FLICKER_A.forEach((v, i) => {
    if (b + i < TOTAL) {
      shimmerA[b + i] = Math.max(shimmerA[b + i], v);
      shimmerB[b + i] = Math.max(shimmerB[b + i], FLICKER_B[i]);
    }
  });

// Damage after each bomb: the body blinks red for HURT ticks, the whole picture shakes with an RGB
// split for the length of GLITCH, and the board takes a brief red flash.
const DAMAGE_RED = "#ff2a2a";
const HURT = 28;
const GLITCH = [[-4, 1], [4, -2], [-3, 0], [3, 2], [-2, -1], [2, 0], [-1, 1]];
const RED_FLASH = [0.22, 0.12, 0.05];
const hurt = new Array(TOTAL).fill(0), glitch = new Array(TOTAL).fill(""), redFlash = new Array(TOTAL).fill(0);
for (const { tick } of explosions) {
  for (let i = 0; i < HURT && tick + i < TOTAL; i++) hurt[tick + i] = Math.floor(i / 3) % 2 === 0 ? 1 : 0;
  GLITCH.forEach(([dx, dy], i) => {
    if (tick + i < TOTAL) glitch[tick + i] = `${dx},${dy}`;
  });
  RED_FLASH.forEach((v, i) => {
    if (tick + i < TOTAL) redFlash[tick + i] = Math.max(redFlash[tick + i], v);
  });
}

// ---- Drawing helpers ----------------------------------------------------------------------------
const cx = (x) => PAD + x * STEP + CELL / 2;
const cy = (y) => PAD + y * STEP + CELL / 2;
const trail = `M${path.map(([x, y]) => `${cx(x)} ${cy(y)}`).join(" L")}`;

// Steps through per-tick values, emitting a keyframe only when the value changes.
function keyframes(name, valueAt, render) {
  let frames = "", last;
  for (let t = 0; t < TOTAL; t++) {
    const v = valueAt(t);
    if (v !== last) frames += `${pct(t)}{${render(v)}}`;
    last = v;
  }
  return `@keyframes ${name}{${frames}100%{${render(valueAt(TOTAL - 1))}}}`;
}

// The snake is a square-dashed stroke along the head's trail (one dash per cell, mitred at
// corners), revealed through a mask whose dash spans exactly the cells the body occupies.
const bodyDash = (t) => {
  const head = Math.min(t, T - 1) + START_LEN - 1, n = lengthAt[t];
  const len = STEP * (n - 1) + CELL;
  const start = STEP * (head - n + 1) - CELL / 2;
  return `stroke-dasharray:${len} 100000;stroke-dashoffset:${-start}`;
};

// Orange-only noise for the shimmer: each cell is a deep, mid or bright orange, so a bite makes the
// body flicker in brightness like the hero graph, never towards white.
const SHIMMER = ["#82391a", "#c4501a", "#ff6b1a", "#ff8a3d"];
function noisePattern(id, seed) {
  let cells = "";
  for (let y = 0; y < 7; y++)
    for (let x = 0; x < 9; x++)
      cells += `<rect x="${x * STEP}" y="${y * STEP}" width="${CELL}" height="${CELL}" fill="${SHIMMER[Math.floor(rand(seed + y * 9 + x) * SHIMMER.length)]}"/>`;
  return `<pattern id="${id}" patternUnits="userSpaceOnUse" x="${PAD}" y="${PAD}" width="${9 * STEP}" height="${7 * STEP}">${cells}</pattern>`;
}

// The body is orange, each square at a slightly different brightness, like the hero staircase.
function bodyPattern(accent) {
  let cells = "";
  for (let x = 0; x < COLS; x++)
    for (let y = 0; y < ROWS; y++)
      cells += `<rect x="${cx(x) - CELL / 2}" y="${cy(y) - CELL / 2}" width="${CELL}" height="${CELL}" fill="${accent}" fill-opacity="${(0.72 + rand(x * 13 + y * 71 + 3) * 0.28).toFixed(2)}"/>`;
  return `<pattern id="paint" patternUnits="userSpaceOnUse" x="0" y="0" width="${WIDTH}" height="${HEIGHT}">${cells}</pattern>`;
}

// Readout digits change only when their value does: one text element per value, shown for its span.
function readout(id, x, valueAt) {
  const spans = [];
  for (let t = 0; t < TOTAL; t++) {
    const v = valueAt(t);
    if (!spans.length || spans.at(-1).v !== v) spans.push({ v, from: t, to: t });
    else spans.at(-1).to = t;
  }
  if (spans.length === 1) return `<text x="${x}" y="${METER_TOP + 9}" class="ro">${String(spans[0].v).padStart(2, "0")}</text>`;
  return spans
    .map((s, i) => {
      const name = `${id}${i}`;
      return `<text x="${x}" y="${METER_TOP + 9}" class="ro" style="animation-name:${name}">${String(s.v).padStart(2, "0")}</text><style>@keyframes ${name}{0%{opacity:0}${pct(s.from)}{opacity:1}${s.to + 1 < TOTAL ? `${pct(s.to + 1)}{opacity:0}` : ""}100%{opacity:${s.to + 1 >= TOTAL ? 1 : 0}}}</style>`;
    })
    .join("\n");
}

function render(theme) {
  // Board: empty cells everywhere, active squares on top until eaten, back when the loop restarts.
  let board = "";
  for (let x = 0; x < COLS; x++)
    for (let y = 0; y < ROWS; y++)
      board += `<rect x="${cx(x) - CELL / 2}" y="${cy(y) - CELL / 2}" width="${CELL}" height="${CELL}"/>`;
  // Finale overlay: every cell, each starting its flicker when the sweep front reaches it.
  const colours = [...PALETTE, theme.accent];
  let sweep = "";
  for (let x = 0; x < COLS; x++)
    for (let y = 0; y < ROWS; y++) {
      const [a, b, c] = [1, 2, 3].map((n) => colours[Math.floor(rand(x * 41 + y * 7 + n * 101) * colours.length)]);
      const delay = ((sweepAt(x, y) - (T + 6)) * TICK).toFixed(3);
      sweep += `<rect class="sw" style="--a:${a};--b:${b};--c:${c};animation-delay:${delay}s" x="${cx(x) - CELL / 2}" y="${cy(y) - CELL / 2}" width="${CELL}" height="${CELL}"/>`;
    }
  // Explosions: a colour blast wave across nearby squares, a big flash, two shockwave rings, 24
  // glowing shards, and the snake's lost tail blown off as tumbling debris.
  let booms = "";
  const cellRect = (x, y) => `x="${cx(x) - CELL / 2}" y="${cy(y) - CELL / 2}" width="${CELL}" height="${CELL}"`;
  explosions.forEach(({ tick, k, lost }, e) => {
    const [x, y] = k.split(",").map(Number);
    const at = (t) => (t * TICK).toFixed(3), delay = at(tick);
    for (let dx = -2; dx <= 2; dx++)
      for (let dy = -2; dy <= 2; dy++) {
        const d = Math.abs(dx) + Math.abs(dy);
        if (!d || d > 2 || !inside(x + dx, y + dy)) continue;
        const [a, b] = [1, 2].map((n) => colours[Math.floor(rand(e * 53 + dx * 7 + dy * 11 + n * 97) * colours.length)]);
        booms += `<rect class="blast" style="--a:${a};--b:${b};animation-delay:${at(tick + d)}s" ${cellRect(x + dx, y + dy)}/>`;
      }
    booms += `<rect class="flash" style="animation-delay:${delay}s" ${cellRect(x, y)} fill="${colours[(e + 3) % colours.length]}"/>`;
    for (let s = 0; s < 24; s++) {
      const angle = (s / 24) * Math.PI * 2 + rand(e * 31 + s) * 0.3;
      const dist = 30 + rand(e * 17 + s * 3) * 44;
      const size = 5 + Math.round(rand(e * 7 + s * 11) * 5);
      const c = colours[Math.floor(rand(e * 13 + s * 5) * colours.length)];
      booms += `<rect class="shard" style="color:${c};--dx:${(Math.cos(angle) * dist).toFixed(1)}px;--dy:${(Math.sin(angle) * dist).toFixed(1)}px;--r:${Math.round(rand(e + s * 19) * 360)}deg;animation-delay:${delay}s" x="${cx(x) - size / 2}" y="${cy(y) - size / 2}" width="${size}" height="${size}" fill="${c}"/>`;
    }
    booms += `<rect class="ring" style="animation-delay:${delay}s" ${cellRect(x, y)} fill="none" stroke="${colours[e % colours.length]}" stroke-width="2.5"/>`;
    booms += `<rect class="ring" style="animation-delay:${at(tick + 3)}s" ${cellRect(x, y)} fill="none" stroke="${colours[(e + 2) % colours.length]}" stroke-width="1.5"/>`;
    // Debris: each blown-off tail square tumbles away from the blast, flickering red as it goes.
    lost.forEach(([lx, ly], j) => {
      const vx = lx - x || rand(e * 3 + j) - 0.5, vy = ly - y || rand(e * 5 + j) - 0.5, len = Math.hypot(vx, vy);
      const dist = 24 + rand(e * 41 + j) * 34, jitter = () => (rand(e * 59 + j * 13 + dist) - 0.5) * 16;
      booms += `<rect class="debris" style="--dx:${((vx / len) * dist + jitter()).toFixed(1)}px;--dy:${((vy / len) * dist + jitter()).toFixed(1)}px;--r:${Math.round((rand(e * 71 + j) - 0.5) * 540)}deg;animation-delay:${delay}s" ${cellRect(lx, ly)}/>`;
    });
  });
  const foods = [...food.entries()]
    .map(([k, d], i) => {
      const t = eatenAt.get(k);
      return `<rect class="food" style="animation-name:f${i}" x="${cx(d.x) - CELL / 2}" y="${cy(d.y) - CELL / 2}" width="${CELL}" height="${CELL}" fill="${theme.dots[d.level]}"/><style>@keyframes f${i}{0%{opacity:1}${pct(t)}{opacity:0}${pct(sweepAt(d.x, d.y) + 5)}{opacity:1}100%{opacity:1}}</style>`;
    })
    .join("\n");

  // Meter: 96 bars stepping on the snake's beat, a beam advancing one bar per move.
  const n = Math.floor(BOARD_W / 8.25);
  let bars = "", hot = [];
  for (let i = 0; i < n; i++) {
    const h = Math.min(1, 0.2 + 0.55 * ((Math.sin(i / 6) + 1) / 2) * (0.5 + 0.5 * rand(i)) + 0.25 * rand(i + 31));
    const isHot = rand(i + 63) > 0.94;
    const x = (PAD + (i + 0.5) * (BOARD_W / n)).toFixed(1);
    if (isHot) hot.push(x);
    bars += `<line class="bar${isHot ? " hot" : ""}" style="animation-delay:${(-(i % 8) * TICK).toFixed(3)}s" x1="${x}" x2="${x}" y1="${METER_TOP + METER_PAD + METER_H}" y2="${(METER_TOP + METER_PAD + METER_H - h * METER_H).toFixed(1)}"/>`;
  }
  const beamW = 40;
  const ro = [
    ["len", (t) => lengthAt[t]],
    ["eat", (t) => eatenCountAt(t)],
    ["sum", () => data.totalContributions],
  ];
  const readouts = hot
    .slice(0, 3)
    .map((x, i) => `${readout(ro[i][0], x, ro[i][1])}<line x1="${x}" x2="${x}" y1="${METER_TOP + 12}" y2="${METER_TOP + 15}" stroke="${theme.accent}" stroke-opacity=".5"/>`)
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}">
<defs>
<clipPath id="board"><rect x="${PAD - 1}" y="${PAD - 1}" width="${BOARD_W + 2}" height="${BOARD_H + 2}"/></clipPath>
<mask id="body" maskUnits="userSpaceOnUse" x="0" y="0" width="${WIDTH}" height="${HEIGHT}"><path class="reveal" d="${trail}" fill="none" stroke="#fff" stroke-width="${CELL + 2}" stroke-linejoin="miter"/></mask>
${bodyPattern(theme.accent)}
${noisePattern("noiseA", 11)}
${noisePattern("noiseB", 97)}
<filter id="rgb" x="-5%" y="-5%" width="110%" height="110%"><feColorMatrix in="SourceGraphic" values="1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0" result="r"/><feOffset in="r" dx="3" result="ro"/><feColorMatrix in="SourceGraphic" values="0 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0" result="gb"/><feOffset in="gb" dx="-2" result="gbo"/><feBlend in="ro" in2="gbo" mode="screen"/></filter>
<clipPath id="meter"><rect x="${PAD}" y="${METER_TOP + METER_PAD}" width="${BOARD_W}" height="${METER_H}"/></clipPath>
</defs>
<style>
.food{animation-duration:${DUR};animation-iteration-count:infinite;animation-timing-function:steps(1,end)}
.reveal{animation:reveal ${DUR} steps(1,end) infinite}
${keyframes("reveal", (t) => bodyDash(t), (v) => v)}
.snake{animation:fade ${DUR} steps(1,end) infinite}
@keyframes fade{0%{opacity:1}${pct(T + 2)}{opacity:.6}${pct(T + 4)}{opacity:.3}${pct(T + 6)}{opacity:0}100%{opacity:1}}
.head{filter:drop-shadow(0 0 4px ${theme.accent});animation:head ${DUR} steps(1,end) infinite}
/* Blinking squares (bombs look the same) strobe about three times a second, cycling the palette
   with a matching glow; each slot is out of phase with the others. */
.slot{animation-duration:${DUR};animation-timing-function:steps(1,end);animation-iteration-count:infinite}
.slot rect{filter:drop-shadow(0 0 5px currentColor);animation:strobe ${(0.32 * PALETTE.length).toFixed(2)}s steps(1,end) infinite}
/* Explosions: a coloured flash blooms from the bomb under two bursting rings, glowing shards in
   every colour fly out and hold their brightness before fading, nearby squares flicker in a blast
   wave, and the lost tail tumbles away as red-flickering debris. */
.shard,.ring,.flash,.debris{opacity:0;transform-box:fill-box;transform-origin:center;animation-duration:${DUR};animation-iteration-count:infinite;animation-timing-function:cubic-bezier(.15,.8,.3,1)}
.shard{animation-name:shard;filter:drop-shadow(0 0 3px currentColor)}.ring{animation-name:ring}.flash{animation-name:flash}
.debris{animation-name:debris;fill:${theme.accent}}
@keyframes debris{0%{opacity:1;fill:${DAMAGE_RED};transform:translate(0,0) rotate(0) scale(1)}${pct(2)}{fill:${theme.accent}}${pct(4)}{fill:${DAMAGE_RED}}${pct(7)}{fill:${theme.accent}}${pct(24)}{opacity:0;transform:translate(var(--dx),var(--dy)) rotate(var(--r)) scale(.35)}100%{opacity:0}}
.blast{opacity:0;animation:blast ${DUR} steps(1,end) infinite}
@keyframes blast{0%{opacity:.95;fill:var(--a)}${pct(1)}{opacity:.25}${pct(2)}{opacity:.85;fill:var(--b)}${pct(3)}{opacity:.3}${pct(4)}{opacity:.6;fill:var(--a)}${pct(6)}{opacity:0}100%{opacity:0}}
/* Damage: the screen glitches (shake + RGB split), the board flashes red, the body blinks red. */
.screen{animation:glitch ${DUR} steps(1,end) infinite}
${keyframes("glitch", (t) => glitch[t], (v) => (v ? `transform:translate(${v.split(",")[0]}px,${v.split(",")[1]}px);filter:url(#rgb)` : "transform:none;filter:none"))}
.redflash{opacity:0;animation:redflash ${DUR} steps(1,end) infinite}
${keyframes("redflash", (t) => redFlash[t], (v) => `opacity:${v}`)}
.hurt{opacity:0;animation:hurt ${DUR} steps(1,end) infinite}
${keyframes("hurt", (t) => hurt[t], (v) => `opacity:${v}`)}
@keyframes shard{0%{opacity:1;transform:translate(0,0) rotate(0) scale(1)}${pct(12)}{opacity:1;transform:translate(calc(var(--dx) * .85),calc(var(--dy) * .85)) rotate(calc(var(--r) * .85)) scale(.8)}${pct(20)}{opacity:0;transform:translate(var(--dx),var(--dy)) rotate(var(--r)) scale(.3)}100%{opacity:0}}
@keyframes ring{0%{opacity:1;transform:scale(1)}${pct(12)}{opacity:0;transform:scale(7)}100%{opacity:0}}
@keyframes flash{0%{opacity:1;transform:scale(1)}${pct(8)}{opacity:0;transform:scale(4)}100%{opacity:0}}
@keyframes strobe{${PALETTE.map((c, i) => `${((i * 100) / PALETTE.length).toFixed(2)}%{opacity:1;fill:${c};color:${c}}${(((i + 0.55) * 100) / PALETTE.length).toFixed(2)}%{opacity:0}`).join("")}100%{opacity:0}}
/* Finale sweep: each cell flickers through three palette colours, diffusion-style, then clears. */
.sw{opacity:0;animation:sweep ${DUR} steps(1,end) infinite}
@keyframes sweep{0%{opacity:0}${[
  ["opacity:.95;fill:var(--a)"], ["opacity:.25"], ["opacity:.9;fill:var(--b)"], ["opacity:.15"],
  ["opacity:.75;fill:var(--c)"], ["opacity:.35;fill:var(--a)"], ["opacity:.12"], ["opacity:0"],
].map(([v], i) => `${pct(T + 6 + i)}{${v}}`).join("")}100%{opacity:0}}
${Array.from({ length: BLINKING }, (_, i) =>
  keyframes(
    `slot${i}`,
    (t) => (t < T ? slotsAt[Math.min(t, slotsAt.length - 1)][i] : null),
    (k) => {
      if (!k) return "opacity:0";
      const [x, y] = k.split(",").map(Number);
      return `opacity:1;transform:translate(${cx(x) - CELL / 2}px,${cy(y) - CELL / 2}px)`;
    },
  ),
).join("\n")}
${keyframes("head", (t) => path[Math.min(t, T - 1) + START_LEN - 1], ([x, y]) => `transform:translate(${cx(x) - CELL / 2}px,${cy(y) - CELL / 2}px)`)}
.sa{animation:sa ${DUR} steps(1,end) infinite}.sb{animation:sb ${DUR} steps(1,end) infinite}
${keyframes("sa", (t) => shimmerA[t], (v) => `opacity:${v}`)}
${keyframes("sb", (t) => shimmerB[t], (v) => `opacity:${v}`)}
.bar{stroke:${theme.bar};stroke-opacity:.45;stroke-width:1;transform-box:fill-box;transform-origin:bottom;animation:sway ${(8 * TICK).toFixed(3)}s steps(4,end) infinite alternate}
.bar.hot{stroke:${theme.accent};stroke-opacity:1}
@keyframes sway{from{transform:scaleY(.72)}to{transform:scaleY(1)}}
.beam{animation:beam ${(n * TICK).toFixed(2)}s steps(${n},end) infinite}
@keyframes beam{from{transform:translateX(${-beamW}px)}to{transform:translateX(${BOARD_W}px)}}
.ro{font:500 9px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;fill:${theme.text};text-anchor:middle;letter-spacing:.06em;opacity:0;animation-duration:${DUR};animation-iteration-count:infinite;animation-timing-function:steps(1,end)}
text.ro:not([style]){opacity:1}
@media (prefers-reduced-motion:reduce){*{animation:none!important}.ro{opacity:1}}
</style>
<g class="screen">
<g fill="${theme.dots[0]}">${board}</g>
${foods}
<g>${sweep}</g>
${Array.from({ length: BLINKING }, (_, i) => `<g class="slot" opacity="0" style="animation-name:slot${i}"><rect width="${CELL}" height="${CELL}" style="animation-delay:${(-i * 0.64).toFixed(2)}s"/></g>`).join("")}
<g class="snake" clip-path="url(#board)" mask="url(#body)">
<path d="${trail}" fill="none" stroke="url(#paint)" stroke-width="${CELL}" stroke-dasharray="${CELL} ${GAP}" stroke-dashoffset="${CELL / 2}" stroke-linejoin="miter"/>
<path class="sa" d="${trail}" fill="none" stroke="url(#noiseA)" stroke-width="${CELL}" stroke-dasharray="${CELL} ${GAP}" stroke-dashoffset="${CELL / 2}" stroke-linejoin="miter"/>
<path class="sb" d="${trail}" fill="none" stroke="url(#noiseB)" stroke-width="${CELL}" stroke-dasharray="${CELL} ${GAP}" stroke-dashoffset="${CELL / 2}" stroke-linejoin="miter"/>
<rect class="head" width="${CELL}" height="${CELL}" fill="${theme.accent}"/>
<path class="hurt" d="${trail}" fill="none" stroke="${DAMAGE_RED}" stroke-width="${CELL}" stroke-dasharray="${CELL} ${GAP}" stroke-dashoffset="${CELL / 2}" stroke-linejoin="miter"/>
</g>
<rect class="redflash" x="${PAD - 1}" y="${PAD - 1}" width="${BOARD_W + 2}" height="${BOARD_H + 2}" fill="${DAMAGE_RED}"/>
<g>${booms}</g>
<line x1="${PAD}" x2="${PAD + BOARD_W}" y1="${METER_TOP + METER_PAD + METER_H + 0.5}" y2="${METER_TOP + METER_PAD + METER_H + 0.5}" stroke="${theme.line}"/>
<g clip-path="url(#meter)">${bars}<rect class="beam" x="${PAD}" y="${METER_TOP + METER_PAD}" width="${beamW}" height="${METER_H}" fill="${theme.accent}" fill-opacity=".07"/><line class="beam" x1="${PAD + beamW}" x2="${PAD + beamW}" y1="${METER_TOP + METER_PAD}" y2="${METER_TOP + METER_PAD + METER_H}" stroke="${theme.accent}" stroke-opacity=".6"/></g>
${readouts}
</g>
</svg>
`;
}

mkdirSync(out, { recursive: true });
for (const theme of Object.values(themes)) writeFileSync(join(out, theme.file), render(theme));
console.log(`${food.size} squares (${uneaten} uneaten, ${explosions.length} bombs), ${T} moves (${stalls} stalls), ${DUR} loop, max length ${Math.max(...lengthAt)}, ${data.totalContributions} contributions`);
