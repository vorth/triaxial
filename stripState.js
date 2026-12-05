// stripState.js
// The solver-owned strip state, and its reconciliation across graph edits.
//
// Once the strip solver runs, this state is the ONLY home of positions: the
// weave graph is topology, and a graph vertex is located through the
// crossing table (StripState.passS, see strips.js crossingPosition).
//
// SolverState extends the StripState fields every consumer reads (strips
// layout, position, director, arc, passS - see strips.js) with:
//   strips[i]: + { h, sStart }      node spacing, material coordinate of
//                                   node 0
//   width:     Float32Array(3N)     unit width vector of each segment
//                                   (segment j of a strip, nodes j -> j+1,
//                                   is stored at the slot of node j; an open
//                                   strip's last slot repeats its last
//                                   segment). Perpendicular to its segment;
//                                   varies along the strip only by twist.
//   prev:      Float32Array(3N)     previous positions (XPBD velocity)
//   invMass:   Float32Array(N)
//   contactSign: Int8Array(crossingCount)  over/under at each crossing, as
//                                   the side of n = tA x tB (tangents of its
//                                   first and second pass, in strip
//                                   direction) that pass A must stay on
// Nodes sit at fixed material spacing: node k of strip i is at material
// coordinate sStart + k*h (arc[] stores exactly that). A closed strip's
// length is nodeCount*h; an open strip's is (nodeCount-1)*h.
//
// Reconciliation (reconcileStripState) builds the state for a new strip
// model from the old model+state, one span at a time. A span is the strip
// material between two consecutive crossings:
//   - if the two crossings were adjacent on an old strip, the span's material
//     is copied from there (positions and prev, keeping its arc length);
//   - otherwise it is generated from crossing positions with the over/under
//     offset (strips.js deriveStripState - the same math the renderer used
//     before the solver existed).
// Tails past an end apex copy old material beyond that crossing (up to
// 2*apexExtension) and extrapolate straight if there is less than
// apexExtension. Material coordinates are aligned with the old strip where
// possible, so a strip the edit didn't touch comes back bit-for-bit.

import { DEFAULT_STRIP_PARAMS, createStripState, deriveStripState, crossingPosition, stripPointAt } from "./strips.js";
import { quatFromFrame, quatConj, quatMul } from "./quat.js";

const GRID_EPS = 1e-6;

function passSlot(model, v, stripId, index) {
  const c = model.crossings.get(v);
  const k = c.passes.findIndex((p) => p.strip === stripId && p.index === index);
  return 2 * c.index + k;
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
// unit vector, or null for a vector with no direction
const unit = (a) => {
  const len = Math.hypot(a[0], a[1], a[2]);
  return len > 1e-9 ? [a[0] / len, a[1] / len, a[2] / len] : null;
};
function normalize(a, fallback = [0, 0, 1]) {
  const len = Math.hypot(a[0], a[1], a[2]);
  return len > 1e-12 ? [a[0] / len, a[1] / len, a[2] / len] : fallback.slice();
}

// Material available on a source strip beyond coordinate `s`, going in
// direction `dir` (+1 / -1). Unlimited on a closed strip.
function materialBeyond(state, stripId, s, dir) {
  const st = state.strips[stripId];
  if (st.closed) return Infinity;
  const first = state.arc[st.nodeOffset];
  const last = state.arc[st.nodeOffset + st.nodeCount - 1];
  return dir > 0 ? last - s : s - first;
}

// Plan one new strip: its pieces (one per span, each mapping new material
// coordinates onto a source strip), crossing coordinates, tails and grid.
function planStrip(strip, oldModel, oldState, newModel, derived, params, formerIds) {
  const { verts, closed, id } = strip;
  const n = verts.length;
  const spanCount = closed ? n : n - 1;

  const pieces = [];
  for (let j = 0; j < spanCount; j++) {
    const a = verts[j];
    const b = verts[(j + 1) % n];
    // The span as the old model knows it. An end that is a joined vertex may
    // be there under the id that was merged away (formerIds), so try those.
    let old = oldModel ? oldModel.spanIndex.get(strip.edgeKeys[j]) : null;
    let oa = a;
    let ob = b;
    if (!old && oldModel && formerIds) {
      search: for (const x of [a, ...(formerIds.get(a) || [])]) {
        for (const y of [b, ...(formerIds.get(b) || [])]) {
          const found = oldModel.spanIndex.get(x < y ? x + "_" + y : y + "_" + x);
          if (found) {
            old = found;
            oa = x;
            ob = y;
            break search;
          }
        }
      }
    }
    // material this span should have: one edge length, times the size of
    // the cell it borders
    const want = params.edgeLength * (newModel.spanSize.get(strip.edgeKeys[j]) ?? 1);
    if (old) {
      const os = oldModel.strips[old.strip];
      const on = os.verts.length;
      const forward = os.verts[old.index] === oa;
      const ia = forward ? old.index : (old.index + 1) % on;
      const ib = forward ? (old.index + 1) % on : old.index;
      const sa = oldState.passS[passSlot(oldModel, oa, old.strip, ia)];
      let sb = oldState.passS[passSlot(oldModel, ob, old.strip, ib)];
      const len = oldState.strips[old.strip].length;
      if (forward && sb < sa) sb += len; // across a closed strip's seam
      if (!forward && sb > sa) sb -= len;
      const have = Math.abs(sb - sa);
      if (Math.abs(have - want) < 1e-9) {
        pieces.push({ source: oldState, strip: old.strip, dir: forward ? 1 : -1, sa, sb, len: have, old: true });
      } else {
        // The cell this span borders was resized: the span keeps its curve
        // but gets `want` of material, spread evenly along it. Like new
        // material it is not `old`: its nodes land closer together or
        // further apart than their spacing, and the physics eases them out.
        pieces.push({ source: oldState, strip: old.strip, dir: forward ? 1 : -1, sa, sb, len: want, scale: (sb - sa) / want, old: false });
      }
    } else {
      // New material has exactly its wanted length, mapped proportionally
      // onto the seeded curve (crossings are pinned, so a seeded length
      // would be permanent).
      const sa = derived.passS[passSlot(newModel, a, id, j)];
      let sb = derived.passS[passSlot(newModel, b, id, (j + 1) % n)];
      if (sb < sa) sb += derived.strips[id].length;
      pieces.push({ source: derived, strip: id, dir: 1, sa, sb, len: want, scale: (sb - sa) / want, old: false });
    }
  }

  // Crossing coordinates cs[0..spanCount], anchored so the first forward
  // old piece keeps its old coordinates exactly (offset 0).
  let anchor = pieces.findIndex((p) => p.old && p.dir === 1);
  if (anchor < 0) anchor = pieces.findIndex((p) => !p.old);
  if (anchor < 0) anchor = 0;
  const cs = new Array(spanCount + 1);
  cs[anchor] = pieces[anchor].dir === 1 ? pieces[anchor].sa : 0;
  for (let j = anchor; j < spanCount; j++) {
    const p = pieces[j];
    cs[j + 1] = p.old && p.dir === 1 && cs[j] === p.sa ? p.sb : cs[j] + p.len;
  }
  for (let j = anchor - 1; j >= 0; j--) {
    const p = pieces[j];
    cs[j] = p.old && p.dir === 1 && cs[j + 1] === p.sb ? p.sa : cs[j + 1] - p.len;
  }
  // source coordinate of new coordinate q: old material keeps its arc
  // length (off + dir * q, exact); new or resized material is scaled onto
  // its source curve (scale carries the direction)
  pieces.forEach((p, j) => {
    p.off = p.sa - p.dir * cs[j];
    p.src = p.old ? (q) => p.off + p.dir * q : (q) => p.sa + (q - cs[j]) * p.scale;
  });

  const ext = params.apexExtension;
  const anchorPiece = pieces[anchor];
  const aligned = anchorPiece.old && anchorPiece.dir === 1 && anchorPiece.off === 0;
  const oldLayout = aligned ? oldState.strips[anchorPiece.strip] : null;
  let h, sStart, nodeCount;

  if (closed) {
    const length = cs[spanCount] - cs[0];
    if (aligned && oldLayout.closed && Math.abs(length - oldLayout.length) < 1e-9) {
      ({ h, sStart, nodeCount } = oldLayout);
    } else {
      nodeCount = Math.max(3, Math.round(length / params.nodeSpacing));
      h = length / nodeCount;
      sStart = cs[0];
    }
  } else {
    const p0 = pieces[0];
    const pl = pieces[spanCount - 1];
    const clampTail = (avail) => Math.min(Math.max(avail, ext), 2 * ext);
    const tail0 = clampTail(materialBeyond(p0.source, p0.strip, p0.sa, -p0.dir));
    const tail1 = clampTail(materialBeyond(pl.source, pl.strip, pl.sb, pl.dir));
    const from = cs[0] - tail0;
    const to = cs[spanCount] + tail1;
    if (aligned) {
      h = oldLayout.h;
      const k0 = Math.ceil((from - oldLayout.sStart) / h - GRID_EPS);
      sStart = k0 === 0 ? oldLayout.sStart : oldLayout.sStart + k0 * h;
    } else {
      h = params.nodeSpacing;
      sStart = from;
    }
    nodeCount = Math.max(2, Math.floor((to - sStart) / h + GRID_EPS) + 1);
  }
  return { strip, pieces, cs, closed, h, sStart, nodeCount, spanCount };
}

// Width vector of the segment containing material coordinate `s` on a source
// strip: copied exactly from a solver state, or tangent x director at the
// nearest node of the derived state.
function widthAt(source, stripId, s) {
  const st = source.strips[stripId];
  const m = st.nodeCount;
  if (source.width) {
    const segs = st.closed ? m : m - 1;
    let j = Math.floor((s - st.sStart) / st.h);
    j = st.closed ? ((j % m) + m) % m : Math.min(Math.max(j, 0), segs - 1);
    const o = 3 * (st.nodeOffset + j);
    return [source.width[o], source.width[o + 1], source.width[o + 2]];
  }
  let lo = 0;
  let hi = m - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (source.arc[st.nodeOffset + mid] <= s) lo = mid;
    else hi = mid;
  }
  const k = Math.min(Math.max(lo, 1), m - 2);
  const pos = source.position;
  const o = 3 * (st.nodeOffset + k);
  const T = normalize([pos[o + 3] - pos[o - 3], pos[o + 4] - pos[o - 2], pos[o + 5] - pos[o - 1]]);
  return normalize(cross(T, [source.director[o], source.director[o + 1], source.director[o + 2]]));
}

// Build the solver state for `newModel`.
//   oldModel/oldState: the model and solver state before the edit (both
//     null to build from scratch, e.g. for the seed)
//   seeded: Map<vertexId, {x,y,z}> positions for vertices the old state
//     can't locate (fresh vertices of a placement; every vertex when
//     building from scratch)
//   formerIds: Map<vertexId, [vertexId...]> for vertices that have absorbed
//     others since the old model (strip ends joined by
//     WeaveGraph.joinApexes): the ids that were merged into each, so the
//     spans that ended at those are carried over too
export function reconcileStripState(oldModel, oldState, newModel, seeded, params = DEFAULT_STRIP_PARAMS, formerIds = null) {
  // Positions of every crossing of the new model, for generating new spans.
  const positions = new Map();
  for (const v of newModel.crossings.keys()) {
    const p = seeded.get(v) || (oldModel && crossingPosition(oldModel, oldState, v));
    if (p) positions.set(v, p);
  }
  const derived = deriveStripState(newModel, positions, params, createStripState(newModel));

  const plans = newModel.strips.map((s) => planStrip(s, oldModel, oldState, newModel, derived, params, formerIds));
  const total = plans.reduce((t, p) => t + p.nodeCount, 0);
  const state = {
    strips: [],
    position: new Float32Array(3 * total),
    prev: new Float32Array(3 * total),
    invMass: new Float32Array(total).fill(1),
    director: new Float32Array(3 * total),
    width: new Float32Array(3 * total),
    arc: new Float64Array(total),
    passS: new Float64Array(2 * newModel.crossingCount),
    contactSign: contactSigns(newModel, derived),
  };

  let offset = 0;
  for (const plan of plans) {
    const { strip, pieces, cs, closed, h, sStart, nodeCount, spanCount } = plan;
    const length = closed ? nodeCount * h : (nodeCount - 1) * h;
    const layout = { nodeOffset: offset, nodeCount, closed, length, h, sStart };
    state.strips.push(layout);

    // piece covering new coordinate q (q already wrapped for closed strips)
    const pieceAt = (q) => {
      let lo = 0;
      let hi = spanCount - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cs[mid] <= q) lo = mid;
        else hi = mid - 1;
      }
      return pieces[lo];
    };
    for (let k = 0; k < nodeCount; k++) {
      const sNew = k === 0 ? sStart : sStart + k * h;
      state.arc[offset + k] = sNew;
      const q = closed ? cs[0] + ((((sNew - cs[0]) % length) + length) % length) : sNew;
      const p = pieceAt(q);
      const src = p.src(q);
      const x = stripPointAt(p.source, p.strip, src);
      const xp = p.old ? stripPointAt(p.source, p.strip, src, p.source.prev) : x;
      state.position.set(x, 3 * (offset + k));
      state.prev.set(xp, 3 * (offset + k));
    }

    // segment widths, sampled at segment midpoints: copied exactly from old
    // material, otherwise taken from the derived ribbon and made
    // perpendicular to the new segment; signs kept continuous
    const segs = closed ? nodeCount : nodeCount - 1;
    let prevW = null;
    for (let j = 0; j < segs; j++) {
      const sMid = sStart + (j + 0.5) * h;
      const q = closed ? cs[0] + ((((sMid - cs[0]) % length) + length) % length) : sMid;
      const p = pieceAt(q);
      let wv = widthAt(p.source, p.strip, p.src(q));
      if (!p.old) {
        const a = 3 * (offset + j);
        const b = 3 * (offset + ((j + 1) % nodeCount));
        const pos = state.position;
        const d = normalize([pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], [1, 0, 0]);
        const dd = dot(wv, d);
        wv = normalize([wv[0] - dd * d[0], wv[1] - dd * d[1], wv[2] - dd * d[2]], prevW || [0, 1, 0]);
      }
      if (prevW && dot(wv, prevW) < 0) wv = [-wv[0], -wv[1], -wv[2]];
      state.width.set(wv, 3 * (offset + j));
      prevW = wv;
    }
    if (!closed) state.width.set(prevW, 3 * (offset + nodeCount - 1));

    // crossing table
    const n = strip.verts.length;
    for (let j = 0; j < n; j++) {
      let s = cs[j];
      if (closed) s = sStart + ((((s - sStart) % length) + length) % length);
      state.passS[passSlot(newModel, strip.verts[j], strip.id, j)] = s;
    }
    offset += nodeCount;
  }
  updateDirectors(state);
  return state;
}

// Over/under per crossing, read off the derived geometry, where each pass is
// displaced exactly +-thickness/2 along the crossing normal by the Tait
// rule. Expressed relative to n = tA x tB, which needs no global
// orientation and which the solver can recompute from strip tangents alone.
function contactSigns(model, derived) {
  const signs = new Int8Array(model.crossingCount);
  const pos = derived.position;
  const at = (pass) => {
    const st = derived.strips[pass.strip];
    const m = st.nodeCount;
    const k = pass.node;
    const kp = st.closed ? (k - 1 + m) % m : Math.max(0, k - 1);
    const kn = st.closed ? (k + 1) % m : Math.min(m - 1, k + 1);
    const o = 3 * (st.nodeOffset + k);
    const a = 3 * (st.nodeOffset + kp);
    const b = 3 * (st.nodeOffset + kn);
    return {
      p: [pos[o], pos[o + 1], pos[o + 2]],
      t: [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]],
    };
  };
  for (const c of model.crossings.values()) {
    if (c.passes.length !== 2) continue;
    const A = at(c.passes[0]);
    const B = at(c.passes[1]);
    const n = cross(A.t, B.t);
    signs[c.index] = dot([A.p[0] - B.p[0], A.p[1] - B.p[1], A.p[2] - B.p[2]], n) < 0 ? -1 : 1;
  }
  return signs;
}

// The ties that pull pairs of strip ends together before they are joined
// (WeaveGraph.joinApexes; the pull itself is rapierWeave.js startPull).
// At an apex two strips end, each running a little past the crossing. When
// apexes u and w are joined, the strip that reaches u from its neighbour
// `prev` carries on as the one that reaches w from w's `prev`, and the same
// for the two `next` strips. So each such pair of strips has to come to lie
// on one line, end over end: the crossing points together, and the tail of
// each on the last stretch of the other. Three ties per pair of strips say
// that: material points at the crossing and `reach` either side of it.
// Returns [{ pair, a: { strip, s }, b: { strip, s } }], `pair` being the
// index into `pairs`.
export function joinTies(graph, model, state, pairs, reach) {
  const ties = [];
  pairs.forEach(([u, w], pair) => {
    const nu = graph.apexNeighbors(u);
    const nw = graph.apexNeighbors(w);
    if (!nu || !nw) return;
    for (const side of ["prev", "next"]) {
      const a = stripEndAt(model, state, u, nu[side]);
      const b = stripEndAt(model, state, w, nw[side]);
      if (!a || !b) continue;
      for (const t of [-reach, 0, reach]) {
        ties.push({ pair, a: { strip: a.strip, s: a.s + a.out * t }, b: { strip: b.strip, s: b.s - b.out * t } });
      }
    }
  });
  return ties;
}

// The strip that ends at apex `v` coming from its neighbour `from`: its id,
// the crossing's material coordinate, and which way is outward (the tail).
function stripEndAt(model, state, v, from) {
  const crossing = model.crossings.get(v);
  if (!crossing) return null;
  for (let k = 0; k < crossing.passes.length; k++) {
    const pass = crossing.passes[k];
    const verts = model.strips[pass.strip].verts;
    const atStart = pass.index === 0;
    if (verts[atStart ? 1 : pass.index - 1] !== from) continue;
    return { strip: pass.strip, s: state.passS[2 * crossing.index + k], out: atStart ? -1 : 1 };
  }
  return null;
}

// How the two ends of each pair have to turn on their way to each other.
//
// Ties alone do not say. Pulled straight together, the two ends of a flat
// row meet just as happily with the row folded into a figure of eight, or
// with a full twist in it, as rolled into a ring: all three bring the ends
// tip to tip. What tells them apart is how far the weave turns along the
// way from one end to the other. Walk from the tip of u into the weave and
// on to come out through the tip of w, carrying a frame (heading, surface
// normal). Once the ends are joined that walk is a closed loop around
// whatever the join encloses - a cell, or the whole ring - and the frame
// comes back having made exactly one full turn. Today it has made `theta`
// of that turn about some axis: nothing for a flat row; half or more for
// two ends either side of a notch. The pull has to make the rest.
//
// Rotations that differ by a full turn are the same rotation, so `theta`
// has to be followed along the walk, step by step, as a quaternion: every
// step turns by less than half a turn, so its sign is known.
//
// There are two ways to make the rest, and the weave can only do one of
// each kind:
// - Swing shut. When most of the turn is made already (GUIDE_SWING_FROM or
//   more), the ends just carry on about the same axis. That is two ends
//   either side of a notch closing on the cell between them, or a sheet
//   already rolled most of the way.
// - Roll. Otherwise the weave rolls up, as a flat sheet does: about the
//   axis that lies in the surface, across the line from u to w. Only the
//   part of today's turn that is about that axis counts as made; the rest
//   of it (ends that do not quite face each other in the surface) is left
//   to the ties, because a weave cannot turn in its own plane and a guide
//   that insisted would tear at it. Which way round is free, so whatever
//   lean there already is decides, for all rolling pairs together: pairs
//   along one seam rolling opposite ways would wring the sheet. And they
//   must roll about one axis, so axes within GUIDE_SAME_AXIS of each other
//   are replaced by their mean (each pair's own is good to a degree or so,
//   and a degree is half an edge length at the far end of a long sheet).
//   A positive turn about the roll axis always curls the ends toward the
//   same side of the surface, whichever end of a pair was named first.
//
// Returns one guide per pair that has one:
// { pair, a: { strip, s }, b: { strip, s }, theta, turn, stations }.
// `a` and `b` are the ends of one of the two pairs of strips, at the
// crossing. `turn` is a rotation vector in world space (axis times angle):
// seen from the end at u, what the end at w still has to turn by. `theta`
// is how much of a whole turn about that axis is made already. A roll that
// starts nearly flat (under GUIDE_FLAT_BELOW made) also has `stations`:
// crossings on the way from u to w, as { strip, s }, to be carried along,
// since rolling a flat sheet says where all of it goes.
const GUIDE_SWING_FROM = (150 * Math.PI) / 180;
const GUIDE_FLAT_BELOW = 0.5; // radians
const GUIDE_LEAN_DEADBAND = 0.1; // radians a pair, on average
const GUIDE_STATION_EVERY = 3; // crossings along the way
const GUIDE_SAME_AXIS = Math.cos((45 * Math.PI) / 180);
const GUIDE_SWING_WAY = 8; // crossings on the way, at most, for two ends to count as either side of a notch
const GUIDE_FLAT_LEAN = Math.cos((30 * Math.PI) / 180);
const GUIDE_FLAT_RISE = 0.15;


export function joinGuides(graph, model, state, pairs) {
  const P = (v) => {
    const p = crossingPosition(model, state, v);
    return [p.x, p.y, p.z];
  };
  const edgeKey = (a, b) => (a < b ? a + "_" + b : b + "_" + a);
  const neighbours = new Map();
  for (const [a, b] of graph.edges()) {
    if (!neighbours.has(a)) neighbours.set(a, []);
    if (!neighbours.has(b)) neighbours.set(b, []);
    neighbours.get(a).push(b);
    neighbours.get(b).push(a);
  }
  // every edge borders exactly one weave triangle
  const triangleOf = new Map();
  for (const t of graph.triangles.values()) {
    for (let i = 0; i < 3; i++) triangleOf.set(edgeKey(t.verts[i], t.verts[(i + 1) % 3]), t.verts);
  }
  const shortestPath = (from, to) => {
    const before = new Map([[from, null]]);
    let frontier = [from];
    while (frontier.length && !before.has(to)) {
      const next = [];
      for (const v of frontier) {
        for (const x of neighbours.get(v) || []) {
          if (before.has(x)) continue;
          before.set(x, v);
          next.push(x);
        }
      }
      frontier = next;
    }
    if (!before.has(to)) return null;
    const path = [];
    for (let v = to; v !== null; v = before.get(v)) path.unshift(v);
    return path;
  };
  // frame with heading t (made square to the normal n) as a rotation
  const frame = (t, n) => {
    const heading = unit(sub(t, scale(n, dot(t, n))));
    return heading && quatFromFrame(heading, cross(n, heading), n);
  };
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

  const guides = [];
  const rolling = [];

  pairs.forEach(([u, w], pair) => {
    const nu = graph.apexNeighbors(u);
    const nw = graph.apexNeighbors(w);
    if (!nu || !nw) return;
    const a = stripEndAt(model, state, u, nu.prev);
    const b = stripEndAt(model, state, w, nw.prev);
    const path = shortestPath(u, w);
    if (!a || !b || !path || path.length < 2) return;

    const [pu, pw] = [P(u), P(w)];
    const [uPrev, uNext, wPrev, wNext] = [P(nu.prev), P(nu.next), P(nw.prev), P(nw.next)];
    // the two apex triangles' normals, as the boundary runs: once joined, these agree
    const normalU = unit(cross(sub(uPrev, pu), sub(uNext, pu)));
    const normalW = unit(cross(sub(wPrev, pw), sub(wNext, pw)));
    if (!normalU || !normalW) return;
    const first = frame(sub(mid(uPrev, uNext), pu), normalU); // from the tip of u into the weave
    const last = frame(sub(pw, mid(wPrev, wNext)), normalW); // out through the tip of w
    if (!first || !last) return;

    // carry the frame along the path
    let total = { x: 0, y: 0, z: 0, w: 1 };
    let q = first;
    let normal = normalU;
    const step = (to) => {
      let d = quatMul(to, quatConj(q));
      if (d.w < 0) d = { x: -d.x, y: -d.y, z: -d.z, w: -d.w };
      total = quatMul(d, total);
      q = to;
    };
    let ok = true;
    // is the way from u to w a flat sheet? (leaning no more than
    // GUIDE_FLAT_LEAN from u's normal, and never GUIDE_FLAT_RISE of the
    // distance out of u's plane)
    let flat = Math.abs(dot(sub(pw, pu), normalU)) < GUIDE_FLAT_RISE * Math.hypot(...sub(pw, pu));
    for (let i = 0; i + 1 < path.length && ok; i++) {
      const tri = triangleOf.get(edgeKey(path[i], path[i + 1]));
      const [t0, t1, t2] = tri.map(P);
      let n = unit(cross(sub(t1, t0), sub(t2, t0)));
      if (!n) {
        ok = false;
        break;
      }
      if (dot(n, normal) < 0) n = scale(n, -1);
      normal = n;
      if (dot(n, normalU) < GUIDE_FLAT_LEAN || Math.abs(dot(sub(P(path[i + 1]), pu), normalU)) > GUIDE_FLAT_RISE * Math.hypot(...sub(pw, pu))) flat = false;
      const f = frame(sub(P(path[i + 1]), P(path[i])), n);
      if (!f) ok = false;
      else step(f);
    }
    // the walk arrives on w's triangle: on the same side of the surface as
    // the join takes it to be, or the join is not one this guide understands
    if (!ok || dot(normal, normalW) < 0) return;
    step(last);

    const sin = Math.hypot(total.x, total.y, total.z);
    const theta = 2 * Math.atan2(sin, total.w); // 0 .. 2 pi
    const axis = sin > 1e-9 ? [total.x / sin, total.y / sin, total.z / sin] : [0, 0, 0];
    const ends = { pair, a: { strip: a.strip, s: a.s }, b: { strip: b.strip, s: b.s } };
    if (theta >= GUIDE_SWING_FROM && path.length <= GUIDE_SWING_WAY) {
      guides.push({ ...ends, theta, turn: scale(axis, 2 * Math.PI - theta) });
      return;
    }
    // Not a sheet to roll up (a weave in the round, or a flap hanging off
    // one): no guide. What `theta` means there is anyone's guess, and a
    // rigid guide built on it fights the weave until it sticks; the ropes
    // pull it as it is.
    if (!flat) return;
    const roll = unit(cross(normalU, sub(pw, pu))) || normalize(cross(normalU, sub(mid(uPrev, uNext), pu)), [1, 0, 0]);
    const stations = [];
    for (let i = GUIDE_STATION_EVERY; i < path.length - 2; i += GUIDE_STATION_EVERY) {
      const crossing = model.crossings.get(path[i]);
      if (crossing && crossing.passes.length) stations.push({ strip: crossing.passes[0].strip, s: state.passS[2 * crossing.index] });
    }
    rolling.push({ guide: guides.length, roll, made: scale(axis, theta), stations });
    guides.push(ends);
  });

  // the rolling pairs: one axis for each seam, one way round for all. (A
  // pair named the other way round has the opposite axis and means the
  // same motion, so axes are compared and averaged up to sign.)
  const taken = new Set();
  rolling.forEach((first, i) => {
    if (taken.has(i)) return;
    const group = rolling.filter((other, j) => !taken.has(j) && Math.abs(dot(other.roll, first.roll)) > GUIDE_SAME_AXIS);
    rolling.forEach((other, j) => {
      if (group.includes(other)) taken.add(j);
    });
    const facing = group.map((other) => Math.sign(dot(other.roll, first.roll)));
    const mean = unit(group.reduce((sum, other, k) => [0, 1, 2].map((d) => sum[d] + facing[k] * other.roll[d]), [0, 0, 0])) || first.roll;
    group.forEach((other, k) => {
      other.roll = scale(mean, facing[k]);
    });
  });
  const lean = rolling.reduce((sum, r) => sum + dot(r.made, r.roll), 0);
  const sense = lean < -GUIDE_LEAN_DEADBAND * rolling.length ? -1 : 1;
  for (const r of rolling) {
    const axis = scale(r.roll, sense);
    const made = Math.max(dot(r.made, axis), 0);
    Object.assign(guides[r.guide], { theta: made, turn: scale(axis, 2 * Math.PI - made) });
    if (made < GUIDE_FLAT_BELOW) guides[r.guide].stations = r.stations;
  }
  return guides;
}

// Bringing a loose piece to where it is to be joined. When the two ends of
// a pair are on different pieces of the design (WeaveGraph.addPiece), no
// weave runs between them, so nothing has to bend: the smaller piece is
// simply picked up, turned and put down where its ends meet the ends they
// are paired with, as a weaver would offer up a cap to the place it is to
// go. That is a rigid move of all its nodes, here, before any pull; the
// caller rebuilds the world afterwards.
//
// The move is the rotation and shift that best take three points at each
// of the piece's paired ends to where they should be once joined (least
// squares, by Horn's method: the quaternion is the leading eigenvector of
// a 4 x 4 matrix built from the two sets of points):
// - the end itself, to the end it is paired with;
// - a point one edge length off along its triangle's normal (as the
//   boundary runs), to the same on the other: joined, the two normals agree;
// - a point one edge length out along its tip, to one edge length back
//   along the other's: joined, the tips point at each other.
// So one pair is enough to place a piece (tip to tip, same side up), and
// three settle it even when its ends are not the same distance apart as
// the ends they are going to: it sits evenly between them, and the pull
// closes what is left.
//
// Returns the pieces moved: [{ pairs, strips, shift }], `pairs` the indices
// of the pairs that moved it, `strips` its strips, `shift` how far its
// middle went.
export function bringPieces(graph, model, state, pairs) {
  const piece = graph.pieces();
  const size = new Map();
  for (const p of piece.values()) size.set(p, (size.get(p) || 0) + 1);
  // the piece that moves for each pair: the smaller of the two it joins
  // (the newer, the one with the later vertices, if they are the same size)
  const moves = new Map(); // piece -> [{ pair, from, to }]
  pairs.forEach(([u, w], pair) => {
    const [pu, pw] = [piece.get(u), piece.get(w)];
    if (pu === undefined || pw === undefined || pu === pw) return;
    const smaller = size.get(pu) !== size.get(pw) ? size.get(pu) < size.get(pw) : u > w;
    const [from, to] = smaller ? [u, w] : [w, u];
    const moving = piece.get(from);
    if (!moves.has(moving)) moves.set(moving, []);
    moves.get(moving).push({ pair, from, to });
  });

  const pos = state.position;
  const brought = [];
  for (const [moving, ends] of moves) {
    const P = (v) => {
      const p = crossingPosition(model, state, v);
      return p && [p.x, p.y, p.z];
    };
    // an end's place, its triangle's normal, and the way its tip points
    const frame = (v) => {
      const n = graph.apexNeighbors(v);
      const [p, a, b] = [P(v), n && P(n.prev), n && P(n.next)];
      if (!p || !a || !b) return null;
      const normal = unit(cross(sub(a, p), sub(b, p)));
      const tip = unit(sub(p, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]));
      return normal && tip ? { p, normal, tip } : null;
    };
    const here = [];
    const there = [];
    for (const { from, to } of ends) {
      const [f, t] = [frame(from), frame(to)];
      if (!f || !t) continue;
      here.push(f.p, [f.p[0] + f.normal[0], f.p[1] + f.normal[1], f.p[2] + f.normal[2]], [f.p[0] + f.tip[0], f.p[1] + f.tip[1], f.p[2] + f.tip[2]]);
      there.push(t.p, [t.p[0] + t.normal[0], t.p[1] + t.normal[1], t.p[2] + t.normal[2]], [t.p[0] - t.tip[0], t.p[1] - t.tip[1], t.p[2] - t.tip[2]]);
    }
    if (!here.length) continue;
    const mean = (points) => points.reduce((sum, p) => [sum[0] + p[0] / points.length, sum[1] + p[1] / points.length, sum[2] + p[2] / points.length], [0, 0, 0]);
    const [c0, c1] = [mean(here), mean(there)];
    // S[i][j] = sum of here_i * there_j, about the two middles
    const S = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    here.forEach((h, k) => {
      const [a, b] = [sub(h, c0), sub(there[k], c1)];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S[i][j] += a[i] * b[j];
    });
    const N = [
      [S[0][0] + S[1][1] + S[2][2], S[1][2] - S[2][1], S[2][0] - S[0][2], S[0][1] - S[1][0]],
      [S[1][2] - S[2][1], S[0][0] - S[1][1] - S[2][2], S[0][1] + S[1][0], S[2][0] + S[0][2]],
      [S[2][0] - S[0][2], S[0][1] + S[1][0], -S[0][0] + S[1][1] - S[2][2], S[1][2] + S[2][1]],
      [S[0][1] - S[1][0], S[2][0] + S[0][2], S[1][2] + S[2][1], -S[0][0] - S[1][1] + S[2][2]],
    ];
    const [qw, qx, qy, qz] = leadingEigenvector(N);
    const turn = (v) => {
      // v turned by the unit quaternion (qw, qx, qy, qz)
      const u = [qx, qy, qz];
      const c = cross(u, v);
      const cc = cross(u, c);
      return [v[0] + 2 * (qw * c[0] + cc[0]), v[1] + 2 * (qw * c[1] + cc[1]), v[2] + 2 * (qw * c[2] + cc[2])];
    };

    const strips = [];
    model.strips.forEach((strip, i) => {
      if (piece.get(strip.verts[0]) !== moving) return;
      strips.push(i);
      const st = state.strips[i];
      for (let k = 0; k < st.nodeCount; k++) {
        const o = 3 * (st.nodeOffset + k);
        const at = turn([pos[o] - c0[0], pos[o + 1] - c0[1], pos[o + 2] - c0[2]]);
        pos.set([c1[0] + at[0], c1[1] + at[1], c1[2] + at[2]], o);
        state.width.set(turn([state.width[o], state.width[o + 1], state.width[o + 2]]), o);
      }
    });
    brought.push({ pairs: ends.map((e) => e.pair), strips, shift: Math.hypot(...sub(c1, c0)) });
  }
  if (brought.length) {
    state.prev.set(pos);
    updateDirectors(state);
  }
  return brought;
}

// The unit eigenvector of a symmetric matrix with the largest eigenvalue,
// by Jacobi rotations.
function leadingEigenvector(matrix) {
  const n = matrix.length;
  const A = matrix.map((row) => row.slice());
  const V = A.map((_, i) => A.map((__, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        off += A[p][q] * A[p][q];
        if (Math.abs(A[p][q]) < 1e-300) continue;
        const theta = (A[q][q] - A[p][p]) / (2 * A[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const cs = 1 / Math.sqrt(t * t + 1);
        const sn = t * cs;
        for (let k = 0; k < n; k++) {
          const [akp, akq] = [A[k][p], A[k][q]];
          A[k][p] = cs * akp - sn * akq;
          A[k][q] = sn * akp + cs * akq;
        }
        for (let k = 0; k < n; k++) {
          const [apk, aqk] = [A[p][k], A[q][k]];
          A[p][k] = cs * apk - sn * aqk;
          A[q][k] = sn * apk + cs * aqk;
        }
        for (let k = 0; k < n; k++) {
          const [vkp, vkq] = [V[k][p], V[k][q]];
          V[k][p] = cs * vkp - sn * vkq;
          V[k][q] = sn * vkp + cs * vkq;
        }
      }
    }
    if (off < 1e-22) break;
  }
  let best = 0;
  for (let i = 1; i < n; i++) if (A[i][i] > A[best][best]) best = i;
  const v = V.map((row) => row[best]);
  const length = Math.hypot(...v) || 1;
  return v.map((x) => x / length);
}

// Punch: mirror the part of the weave within `radius` of `center` through
// the plane of its rim, so a bump there comes out on the other side (and a
// saddle swaps its ups and downs). Which way a non-hexagon cell curls is
// decided by whatever broke the symmetry when it was placed, and the two
// ways are both stable, so this is how the user picks the other one.
//
// The rim is the band of nodes between 0.6 and 1 radius; its best-fit plane
// is the mirror. Nodes within half the radius are mirrored fully and the
// effect fades to nothing at the radius, so the weave stays continuous. A
// weave that lies entirely within the radius is mirrored whole. Positions
// and width vectors are changed in place; material coordinates and the
// crossing table are not, so the caller only has to rebuild the physics
// world, which eases the stretched segments back to length. Mirroring
// swaps the two passes at a crossing; the crossing joints put them back,
// one thickness, when the world is rebuilt.
// Returns the number of nodes moved (0: nothing there, or no plane).
export function punchStripState(state, center, radius) {
  const pos = state.position;
  const N = pos.length / 3;
  const c = [center.x, center.y, center.z];
  const dist = new Float64Array(N);
  const inside = [];
  const rim = [];
  for (let k = 0; k < N; k++) {
    dist[k] = Math.hypot(pos[3 * k] - c[0], pos[3 * k + 1] - c[1], pos[3 * k + 2] - c[2]);
    if (dist[k] < radius) {
      inside.push(k);
      if (dist[k] > 0.6 * radius) rim.push(k);
    }
  }
  if (inside.length < 3) return 0;
  const plane = fitPlane(pos, rim.length >= 8 ? rim : inside);
  if (!plane) return 0;
  const { point, normal } = plane;

  const whole = inside.length === N;
  const weightAt = (d) => {
    if (whole) return 1;
    const t = Math.min(Math.max((radius - d) / (0.5 * radius), 0), 1);
    return t * t * (3 - 2 * t);
  };

  let moved = 0;
  for (const k of inside) {
    const wt = weightAt(dist[k]);
    if (wt === 0) continue;
    const h = (pos[3 * k] - point[0]) * normal[0] + (pos[3 * k + 1] - point[1]) * normal[1] + (pos[3 * k + 2] - point[2]) * normal[2];
    for (let i = 0; i < 3; i++) pos[3 * k + i] -= 2 * wt * h * normal[i];
    moved++;
  }

  // width vectors: one per segment, stored at the segment's first node
  const wd = state.width;
  for (const st of state.strips) {
    const m = st.nodeCount;
    const segs = st.closed ? m : m - 1;
    for (let j = 0; j < segs; j++) {
      const a = st.nodeOffset + j;
      const b = st.nodeOffset + ((j + 1) % m);
      const wt = weightAt((dist[a] + dist[b]) / 2);
      if (wt === 0 || (dist[a] >= radius && dist[b] >= radius)) continue;
      const o = 3 * a;
      const along = wd[o] * normal[0] + wd[o + 1] * normal[1] + wd[o + 2] * normal[2];
      const x = [wd[o] - 2 * wt * along * normal[0], wd[o + 1] - 2 * wt * along * normal[1], wd[o + 2] - 2 * wt * along * normal[2]];
      // make it perpendicular to the moved segment again
      const d = normalize([pos[3 * b] - pos[o], pos[3 * b + 1] - pos[o + 1], pos[3 * b + 2] - pos[o + 2]], [1, 0, 0]);
      const dd = dot(x, d);
      wd.set(normalize([x[0] - dd * d[0], x[1] - dd * d[1], x[2] - dd * d[2]], [wd[o], wd[o + 1], wd[o + 2]]), o);
    }
    if (!st.closed && segs > 0) {
      const last = 3 * (st.nodeOffset + segs - 1);
      wd.set([wd[last], wd[last + 1], wd[last + 2]], 3 * (st.nodeOffset + m - 1));
    }
  }
  state.prev.set(pos);
  updateDirectors(state);
  return moved;
}

// Least-squares plane through the nodes `ids` of a flat xyz array: their
// centroid and the direction they spread least in (the eigenvector of the
// covariance matrix with the smallest eigenvalue, by Jacobi rotations).
// Null if the nodes don't spread in two directions (a line or a point).
function fitPlane(pos, ids) {
  const point = [0, 0, 0];
  for (const k of ids) for (let i = 0; i < 3; i++) point[i] += pos[3 * k + i] / ids.length;
  const A = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const k of ids) {
    const d = [pos[3 * k] - point[0], pos[3 * k + 1] - point[1], pos[3 * k + 2] - point[2]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) A[i][j] += d[i] * d[j];
  }
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (const [p, q] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ]) {
      off += A[p][q] * A[p][q];
      if (Math.abs(A[p][q]) < 1e-300) continue;
      const theta = (A[q][q] - A[p][p]) / (2 * A[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const cs = 1 / Math.sqrt(t * t + 1);
      const sn = t * cs;
      for (let k = 0; k < 3; k++) {
        const akp = A[k][p];
        const akq = A[k][q];
        A[k][p] = cs * akp - sn * akq;
        A[k][q] = sn * akp + cs * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = A[p][k];
        const aqk = A[q][k];
        A[p][k] = cs * apk - sn * aqk;
        A[q][k] = sn * apk + cs * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = V[k][p];
        const vkq = V[k][q];
        V[k][p] = cs * vkp - sn * vkq;
        V[k][q] = sn * vkp + cs * vkq;
      }
    }
    if (off < 1e-24) break;
  }
  const order = [0, 1, 2].sort((i, j) => A[i][i] - A[j][j]);
  // the middle eigenvalue must be clearly positive, or there is no plane
  if (!(A[order[1]][order[1]] > 1e-9 * Math.max(A[order[2]][order[2]], 1e-30))) return null;
  const s = order[0];
  return { point, normal: normalize([V[0][s], V[1][s], V[2][s]]) };
}

// Ribbon normal per node, N = b x T, with b the average of the node's
// adjacent segment widths.
export function updateDirectors(state) {
  const pos = state.position;
  const dir = state.director;
  const wd = state.width;
  for (const st of state.strips) {
    const m = st.nodeCount;
    for (let k = 0; k < m; k++) {
      const kp = st.closed ? (k - 1 + m) % m : Math.max(0, k - 1);
      const kn = st.closed ? (k + 1) % m : Math.min(m - 1, k + 1);
      const a = 3 * (st.nodeOffset + kp);
      const b = 3 * (st.nodeOffset + kn);
      const T = normalize([pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], [1, 0, 0]);
      const w0 = 3 * (st.nodeOffset + kp);
      const w1 = 3 * (st.nodeOffset + k);
      const sgn = wd[w0] * wd[w1] + wd[w0 + 1] * wd[w1 + 1] + wd[w0 + 2] * wd[w1 + 2] < 0 ? -1 : 1;
      const B = [wd[w1] + sgn * wd[w0], wd[w1 + 1] + sgn * wd[w0 + 1], wd[w1 + 2] + sgn * wd[w0 + 2]];
      const N = normalize(cross(normalize(B, [wd[w1], wd[w1 + 1], wd[w1 + 2]]), T));
      dir.set(N, 3 * (st.nodeOffset + k));
    }
  }
}
