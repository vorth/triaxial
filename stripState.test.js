// stripState.test.js
// Run with: node --test
//
// Covers the solver-owned strip state (stripState.js): building it from
// scratch, and span-by-span reconciliation across placements and deletions -
// untouched strips carry over bit-for-bit (positions, prev, width vectors,
// crossing table), existing crossings stay put, place-then-delete restores
// the original crossings, tails stay within bounds, closed strips get a
// uniform grid, and random edit sequences never produce a broken state.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { WeaveGraph } from "./weaveGraph.js";
import { DEFAULT_STRIP_PARAMS, buildStripModel, crossingPosition, stripPointAt } from "./strips.js";
import { seedPlacementPositions } from "./seeding.js";
import { reconcileStripState, joinTies, joinGuides, bringPieces } from "./stripState.js";

const params = DEFAULT_STRIP_PARAMS;
const ext = params.apexExtension;

// ---- shared helpers ---------------------------------------------------

// Seed hexagon with the strips built from scratch (the only time graph
// positions are used).
function seedWithStrips() {
  const g = new WeaveGraph();
  const { hexVerts, apexVerts } = g.seedHexagon();
  const seeded = new Map();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 2;
    seeded.set(hexVerts[i], { x: Math.cos(a), y: Math.sin(a), z: 0 });
  }
  const apexR = Math.cos(Math.PI / 6) + Math.sqrt(3) / 2;
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 2 + Math.PI / 6;
    seeded.set(apexVerts[i], { x: apexR * Math.cos(a), y: apexR * Math.sin(a), z: 0 });
  }
  const model = buildStripModel(g);
  const state = reconcileStripState(null, null, model, seeded, params);
  return { g, w: { model, state }, seeded };
}

// Place an n-gon the way the app will: seed fresh vertices from the strips'
// crossing positions, rebuild the model, reconcile the state.
function place(g, w, v, n) {
  const record = g.placePolygon(v, n);
  if (!record) return null;
  const chain = record.kind === "fuse" ? [record.u, ...record.siteVerts] : [record.u, ...record.siteVerts, record.w];
  const known = chain.map((id) => crossingPosition(w.model, w.state, id));
  const { mid, apex } = seedPlacementPositions(known, record.midVerts.length, record.apexVerts.length);
  const seeded = new Map();
  record.midVerts.forEach((id, i) => seeded.set(id, mid[i]));
  record.apexVerts.forEach((id, i) => seeded.set(id, apex[i]));
  const model = buildStripModel(g, w.model);
  const state = reconcileStripState(w.model, w.state, model, seeded, params);
  return { model, state, record };
}

function remove(g, w, v) {
  if (!g.deleteAt(v)) return null;
  const model = buildStripModel(g, w.model);
  return { model, state: reconcileStripState(w.model, w.state, model, new Map(), params) };
}

function grow(g, w, n, times) {
  for (let i = 0; i < times; i++) {
    const c = g.concaveVertices();
    if (!c.length) break;
    const next = place(g, w, c[(i * 7) % c.length], n);
    if (next) w = next;
  }
  return w;
}

function stripSlice(state, i, array = state.position) {
  const st = state.strips[i];
  return Array.from(array.subarray(3 * st.nodeOffset, 3 * (st.nodeOffset + st.nodeCount)));
}

const sameKeys = (a, b) => a.length === b.length && a.every((k) => b.includes(k));

function dist(p, q) {
  return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
}

// Vertices with an incident edge that is a new span (not a span of the
// previous model): crossings where old and new material meet.
function editBoundary(oldModel, newModel) {
  const verts = new Set();
  for (const s of newModel.strips) {
    s.edgeKeys.forEach((k, i) => {
      if (oldModel.spanIndex.has(k)) return;
      verts.add(s.verts[i]);
      verts.add(s.verts[(i + 1) % s.verts.length]);
    });
  }
  return verts;
}

function checkStateSane(w) {
  const { model, state } = w;
  assert.ok(state.position.every(Number.isFinite));
  assert.ok(state.prev.every(Number.isFinite));
  state.strips.forEach((st, i) => {
    assert.ok(st.nodeCount >= 2);
    // unit width vectors, perpendicular to their segments
    for (let j = 0; j < st.nodeCount; j++) {
      const o = 3 * (st.nodeOffset + j);
      assert.ok(Math.abs(Math.hypot(state.width[o], state.width[o + 1], state.width[o + 2]) - 1) < 1e-5);
    }
    // material coordinates are the uniform grid sStart + k*h
    for (let k = 0; k < st.nodeCount; k++) {
      assert.ok(Math.abs(state.arc[st.nodeOffset + k] - (st.sStart + k * st.h)) < 1e-9);
    }
    // Segments: resampling a curve only shortens chords, and where old and
    // new material meet the gap is at most the over/under offset. Kinks
    // (sharpest after a fuse, which joins two vertices that were apart) can
    // make segments short; the solver restores them. Nodes never coincide.
    const pos = state.position;
    for (let k = 0; k + 1 < st.nodeCount; k++) {
      const o = 3 * (st.nodeOffset + k);
      const d = Math.hypot(pos[o + 3] - pos[o], pos[o + 4] - pos[o + 1], pos[o + 5] - pos[o + 2]);
      assert.ok(d <= st.h * 1.05 + params.thickness && d > 1e-6, `strip ${i} segment ${k}: ${d}`);
    }
    // every pass lies within its strip's material
    const first = state.arc[st.nodeOffset];
    const last = state.arc[st.nodeOffset + st.nodeCount - 1];
    for (const c of model.crossings.values()) {
      c.passes.forEach((pass, k) => {
        if (pass.strip !== i) return;
        const s = state.passS[2 * c.index + k];
        if (st.closed) assert.ok(s >= st.sStart - 1e-9 && s < st.sStart + st.length + 1e-9);
        else assert.ok(s > first && s < last);
      });
    }
  });
}

// ---- tests ------------------------------------------------------------

describe("building from scratch", () => {
  test("seed: crossings land on the seeded vertex positions", () => {
    const { g, w, seeded } = seedWithStrips();
    checkStateSane(w);
    for (const v of g.vertices.keys()) {
      assert.ok(dist(crossingPosition(w.model, w.state, v), seeded.get(v)) < 0.01, `vertex ${v}`);
    }
  });

  test("open strips get tails between apexExtension and twice that", () => {
    const { w } = seedWithStrips();
    for (const [i, s] of w.model.strips.entries()) {
      const st = w.state.strips[i];
      const c0 = w.model.crossings.get(s.verts[0]);
      const s0 = w.state.passS[2 * c0.index + c0.passes.findIndex((p) => p.strip === i)];
      const tail = s0 - st.sStart;
      assert.ok(tail >= ext - st.h - 1e-9 && tail <= 2 * ext + 1e-9, `tail ${tail}`);
    }
  });
});

describe("reconciliation", () => {
  test("strips untouched by a placement carry over bit-for-bit", () => {
    const { g, w: w0 } = seedWithStrips();
    let w = grow(g, w0, 6, 4);
    // give the old state some velocity, so prev is distinguishable
    for (let i = 0; i < w.state.prev.length; i++) w.state.prev[i] = w.state.position[i] - 0.01 * ((i % 7) - 3);
    const before = w;
    const after = place(g, w, g.concaveVertices()[0], 6);
    let untouched = 0;
    after.model.strips.forEach((s, i) => {
      const j = before.model.strips.findIndex((o) => sameKeys(o.edgeKeys, s.edgeKeys));
      if (j < 0) return;
      untouched++;
      assert.deepEqual(stripSlice(after.state, i), stripSlice(before.state, j));
      assert.deepEqual(stripSlice(after.state, i, after.state.prev), stripSlice(before.state, j, before.state.prev));
      assert.deepEqual(stripSlice(after.state, i, after.state.width), stripSlice(before.state, j, before.state.width));
      assert.equal(after.state.strips[i].sStart, before.state.strips[j].sStart);
      for (const v of s.verts) {
        const cA = after.model.crossings.get(v);
        const cB = before.model.crossings.get(v);
        const sA = after.state.passS[2 * cA.index + cA.passes.findIndex((p) => p.strip === i)];
        const sB = before.state.passS[2 * cB.index + cB.passes.findIndex((p) => p.strip === j)];
        assert.equal(sA, sB);
      }
    });
    assert.ok(untouched > 0);
    checkStateSane(after);
  });

  test("existing crossings stay put through placements of every kind", () => {
    const { g, w: w0 } = seedWithStrips();
    let w = grow(g, w0, 6, 5);
    for (const n of [6, 5, 4, 3, 7]) {
      const c = g.concaveVertices();
      const v = c[c.length >> 1];
      const site = g.nestingSiteAt(v);
      const k = site.siteVerts.length;
      for (const size of [n, k + 2, k + 1]) {
        // normal / joinEdge / fuse, whichever applies first
        const old = new Map([...w.model.crossings.keys()].map((id) => [id, crossingPosition(w.model, w.state, id)]));
        const next = place(g, w, v, Math.max(3, size));
        if (!next) continue;
        const boundary = editBoundary(w.model, next.model);
        for (const [id, p] of old) {
          if (!next.model.crossings.has(id)) continue; // fused away
          const d = dist(crossingPosition(next.model, next.state, id), p);
          if (boundary.has(id)) {
            // where old material meets new, the resampled crossing moves by
            // at most a small kink's worth (not for the fused vertex itself,
            // which the merge genuinely moves)
            if (!(next.record.kind === "fuse" && id === next.record.u)) assert.ok(d < 0.05, `${next.record.kind}: edge vertex ${id}: ${d}`);
          } else {
            // away from the edit only resampling (when merged strips need a
            // new node grid) can move a crossing, and only slightly
            assert.ok(d < 2e-3, `${next.record.kind}: vertex ${id}: ${d}`);
          }
        }
        checkStateSane(next);
        w = next;
        break;
      }
    }
  });

  test("place then delete restores the original crossings", () => {
    const { g, w: w0 } = seedWithStrips();
    const w = grow(g, w0, 6, 5);
    const keysBefore = w.model.strips.map((s) => s.edgeKeys.slice().sort().join("|")).sort();
    const posBefore = new Map([...g.vertices.keys()].map((v) => [v, crossingPosition(w.model, w.state, v)]));
    const v = g.concaveVertices()[0];
    const placed = place(g, w, v, 6);
    const deleted = remove(g, placed, placed.record.midVerts[0]);
    assert.ok(deleted, "deletion succeeded");
    const keysAfter = deleted.model.strips.map((s) => s.edgeKeys.slice().sort().join("|")).sort();
    assert.deepEqual(keysAfter, keysBefore);
    const boundary = editBoundary(placed.model, deleted.model);
    for (const [id, p] of posBefore) {
      const d = dist(crossingPosition(deleted.model, deleted.state, id), p);
      assert.ok(d < (boundary.has(id) || placed.record.u === id || placed.record.w === id ? 0.05 : 2e-3), `vertex ${id}: ${d}`);
    }
    checkStateSane(deleted);
  });

  test("a fully closed mesh gets closed strips on a uniform grid", () => {
    const { g, w: w0 } = seedWithStrips();
    let w = w0;
    for (const n of [6, 5, 4, 3, 7]) w = grow(g, w, n, [8, 6, 5, 4, 3][[6, 5, 4, 3, 7].indexOf(n)]);
    for (let it = 0; it < 500; it++) {
      const c = g.concaveVertices();
      if (!c.length) break;
      const k = g.nestingSiteAt(c[0]).siteVerts.length;
      w = place(g, w, c[0], Math.max(3, k + 1)) || place(g, w, c[0], k + 2) || w;
    }
    assert.ok(w.model.strips.every((s) => s.closed));
    for (const st of w.state.strips) assert.ok(Math.abs(st.length - st.nodeCount * st.h) < 1e-9);
    checkStateSane(w);
  });

  test("random edit sequences always yield a sane state", () => {
    for (let trial = 0; trial < 40; trial++) {
      let seed = trial + 1;
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const { g, w: w0 } = seedWithStrips();
      let w = w0;
      for (let op = 0; op < 25; op++) {
        try {
          if (rnd() < 0.75) {
            const c = g.concaveVertices();
            if (!c.length) break;
            const v = c[Math.floor(rnd() * c.length)];
            w = place(g, w, v, 3 + Math.floor(rnd() * 5)) || w;
          } else {
            w = remove(g, w, g.boundary[Math.floor(rnd() * g.boundary.length)]) || w;
          }
        } catch {
          // deletion is not reliable yet (see CLAUDE.md) and can corrupt
          // the graph; this test is about the strip state
          break;
        }
        if ([...w.model.crossings.values()].some((c) => c.kind === "irregular")) break;
        checkStateSane(w);
      }
    }
  });
});

// ---- ties for joining strip ends ------------------------------------------

describe("ties for joining strip ends", () => {
  const at = (state, { strip, s }) => {
    const [x, y, z] = stripPointAt(state, strip, s);
    return { x, y, z };
  };

  test("each pair gets three ties for each of its two pairs of strips", () => {
    const { g, w } = seedWithStrips();
    const ends = g.apexVertices();
    const pairs = [
      [ends[0], ends[3]],
      [ends[1], ends[4]],
    ];
    const reach = 0.25;
    const ties = joinTies(g, w.model, w.state, pairs, reach);
    assert.equal(ties.length, 12);
    pairs.forEach(([u, v], pair) => {
      const mine = ties.filter((t) => t.pair === pair);
      assert.equal(mine.length, 6);
      const pu = crossingPosition(w.model, w.state, u);
      const pv = crossingPosition(w.model, w.state, v);
      for (let k = 0; k < 6; k += 3) {
        const [inner, middle, outer] = mine.slice(k, k + 3);
        // the middle tie holds the two ends themselves (a crossing's
        // position is midway between its two strips, half a thickness off each)
        const near = params.thickness;
        assert.ok(dist(at(w.state, middle.a), pu) < near);
        assert.ok(dist(at(w.state, middle.b), pv) < near);
        // the other two hold material `reach` either side, mirrored: where
        // one strip is on its tail, the other is on its last stretch
        for (const tie of [inner, outer]) {
          assert.ok(Math.abs(dist(at(w.state, tie.a), pu) - reach) < near);
          assert.ok(Math.abs(dist(at(w.state, tie.b), pv) - reach) < near);
        }
        const tail = (tie, side, apex) => dist(at(w.state, tie[side]), { x: 0, y: 0, z: 0 }) > dist(apex, { x: 0, y: 0, z: 0 });
        assert.notEqual(tail(inner, "a", pu), tail(inner, "b", pv));
        assert.notEqual(tail(outer, "a", pu), tail(outer, "b", pv));
        assert.notEqual(tail(inner, "a", pu), tail(outer, "a", pu));
        // the two tied strips are different strips
        assert.notEqual(middle.a.strip, middle.b.strip);
      }
      // the two triples of a pair are on different strips
      assert.notEqual(mine[0].a.strip, mine[3].a.strip);
      assert.notEqual(mine[0].b.strip, mine[3].b.strip);
    });
  });

  test("a vertex that is not a strip end gets no ties", () => {
    const { g, w } = seedWithStrips();
    const inner = g.boundary.find((v) => g.faceCount(v) === 3);
    assert.deepEqual(joinTies(g, w.model, w.state, [[inner, g.apexVertices()[0]]], 0.25), []);
  });
});

// ---- which way round the ends of a join have to turn ----------------------

describe("guides for joining strip ends", () => {
  const P = (w, v) => {
    const p = crossingPosition(w.model, w.state, v);
    return [p.x, p.y, p.z];
  };
  const size = (v) => Math.hypot(v[0], v[1], v[2]);
  const degrees = (radians) => (radians * 180) / Math.PI;

  // a flat row of three hexagons, built without physics
  function row() {
    let { g, w } = seedWithStrips();
    for (let i = 0; i < 2; i++) {
      let best = null;
      for (const v of g.placementTargets()) if (!best || P(w, v)[0] > P(w, best)[0]) best = v;
      w = place(g, w, best, 6);
    }
    return { g, w };
  }
  // the two strip ends furthest apart
  function farEnds(g, w) {
    let pair = null;
    let far = 0;
    for (const u of g.apexVertices()) {
      for (const v of g.apexVertices()) {
        const d = dist(crossingPosition(w.model, w.state, u), crossingPosition(w.model, w.state, v));
        if (d > far) [pair, far] = [[u, v], d];
      }
    }
    return pair;
  }

  test("the far ends of a flat row have a whole turn to make, about the axis a sheet rolls on", () => {
    const { g, w } = row();
    const pair = farEnds(g, w);
    const [guide] = joinGuides(g, w.model, w.state, [pair]);
    assert.ok(guide);
    assert.ok(degrees(guide.theta) < 5, `turned already: ${degrees(guide.theta)}`);
    // a whole turn, less whatever lean about that axis the row already has
    assert.ok(Math.abs(degrees(size(guide.turn)) + degrees(guide.theta) - 360) < 1e-6);
    assert.ok(degrees(size(guide.turn)) > 355);
    // the axis lies in the sheet (z = 0 here) and across the line between the ends
    const axis = guide.turn.map((x) => x / size(guide.turn));
    const chord = P(w, pair[1]).map((x, i) => x - P(w, pair[0])[i]);
    assert.ok(Math.abs(axis[2]) < 0.05, `axis ${axis}`);
    assert.ok(Math.abs(axis[0] * chord[0] + axis[1] * chord[1] + axis[2] * chord[2]) < 0.05 * size(chord));
    // and crossings on the way are to be carried along
    assert.ok(guide.stations.length >= 1);
    for (const station of guide.stations) assert.ok(station.strip >= 0 && Number.isFinite(station.s));
  });

  test("ends that do not face each other still roll, and only roll", () => {
    const { g, w } = row();
    const [u, v] = farEnds(g, w);
    // another end at v's end of the row, pointing 60 or 120 degrees away from v
    const other = g
      .apexVertices()
      .filter((x) => x !== v && dist(crossingPosition(w.model, w.state, x), crossingPosition(w.model, w.state, v)) < 2.1 && !g.joinApexes([[u, x]], true).error)[0];
    assert.ok(other !== undefined);
    const [guide] = joinGuides(g, w.model, w.state, [[u, other]]);
    // a whole turn about an axis in the sheet: the turn in the plane that
    // the two tips are apart is not the guide's to make
    assert.ok(Math.abs(degrees(size(guide.turn)) - 360) < 5, `turn ${degrees(size(guide.turn))}`);
    assert.ok(Math.abs(guide.turn[2]) < 0.05 * size(guide.turn), `axis ${guide.turn}`);
  });

  test("naming a pair the other way round asks for the same motion", () => {
    const { g, w } = row();
    const [u, v] = farEnds(g, w);
    const [one] = joinGuides(g, w.model, w.state, [[u, v]]);
    const [other] = joinGuides(g, w.model, w.state, [[v, u]]);
    // v turning about an axis as seen from u is u turning about the opposite axis as seen from v
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(one.turn[i] + other.turn[i]) < 0.05 * size(one.turn));
  });

  test("pairs along one seam turn about one axis, the same way round", () => {
    const { g, w } = row();
    // two pairs that seam the row into a ring around one new hexagon, with two equal rims
    const ends = g.apexVertices();
    let seam = null;
    for (const u of ends) {
      for (const v of ends) {
        for (const x of ends) {
          for (const y of ends) {
            if (seam || new Set([u, v, x, y]).size !== 4) continue;
            const copy = new WeaveGraph();
            copy.loadJSON(JSON.parse(JSON.stringify(g.toJSON())));
            const result = copy.joinApexes([[u, v], [x, y]]);
            if (result.error || result.polygonIds.length !== 1 || copy.polygons.get(result.polygonIds[0]).verts.length !== 6) continue;
            if (copy.boundaries.length === 2 && copy.boundaries[0].length === copy.boundaries[1].length) seam = [[u, v], [x, y]];
          }
        }
      }
    }
    assert.ok(seam, "a seam of two pairs");
    const guides = joinGuides(g, w.model, w.state, seam);
    assert.equal(guides.length, 2);
    for (const guide of guides) assert.ok(degrees(size(guide.turn)) > 350);
    // each pair's own axis is across its own line from end to end, and the
    // two lines are not parallel; the guides agree on one all the same
    // (up to sign: a pair named the other way round has the opposite vector and means the same motion)
    const sameAxis = (p, q) => Math.min(size(p.map((x, i) => x - q[i])), size(p.map((x, i) => x + q[i]))) < 0.02 * size(p);
    assert.ok(sameAxis(guides[0].turn, guides[1].turn), `${guides[0].turn} / ${guides[1].turn}`);
    const swapped = joinGuides(g, w.model, w.state, [seam[0], [seam[1][1], seam[1][0]]]);
    // (the axis shifts a little: a pair's normal is taken at its first end)
    const near = (p, q) => size(p.map((x, i) => x - q[i])) < 0.02 * size(p);
    assert.ok(near(swapped[0].turn, guides[0].turn));
    assert.ok(near(swapped[1].turn, guides[1].turn.map((x) => -x)), "naming a pair the other way round turns its vector over");
  });

  test("ends either side of a notch only have to swing shut", () => {
    const { g, w } = row();
    // neighbouring ends with two nesting vertices between them: joined, they close a triangle
    const loop = g.boundary;
    const ends = loop.filter((x) => g.faceCount(x) === 1);
    let pair = null;
    ends.forEach((u, i) => {
      const v = ends[(i + 1) % ends.length];
      if ((loop.indexOf(v) - loop.indexOf(u) + loop.length) % loop.length === 3) pair = pair || [u, v];
    });
    assert.ok(pair, "a notch");
    const [guide] = joinGuides(g, w.model, w.state, [pair]);
    // the way round the notch has made half its turn in the plane; half is left, about the normal
    assert.ok(Math.abs(degrees(guide.theta) - 180) < 15, `theta ${degrees(guide.theta)}`);
    assert.ok(Math.abs(degrees(size(guide.turn)) - 180) < 15);
    assert.ok(Math.abs(guide.turn[2]) > 0.95 * size(guide.turn), `axis ${guide.turn}`);
    assert.equal(guide.stations, undefined);
  });
});

// ---- bringing a loose piece to where it is joined --------------------------

describe("bringing a loose piece", () => {
  const P = (w, v) => {
    const p = crossingPosition(w.model, w.state, v);
    return [p.x, p.y, p.z];
  };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = (a) => a.map((x) => x / Math.hypot(...a));
  // an end's triangle normal (as the boundary runs) and the way its tip points
  const frame = (g, w, v) => {
    const n = g.apexNeighbors(v);
    const [p, a, b] = [P(w, v), P(w, n.prev), P(w, n.next)];
    return { p, normal: unit(cross(sub(a, p), sub(b, p))), tip: unit(sub(p, a.map((x, i) => (x + b[i]) / 2))) };
  };

  // the seed hexagon, and a loose polygon somewhere else, tilted
  function withLoose(n = 6) {
    const { g, w } = seedWithStrips();
    const baseEnds = g.apexVertices();
    const { polyVerts, apexVerts } = g.addPiece(n);
    const seeded = new Map();
    const R = 1 / (2 * Math.sin(Math.PI / n));
    const put = (v, r, a) => {
      const [x, y] = [r * Math.cos(a), r * Math.sin(a)];
      // tipped about x by 50 degrees, then moved off
      seeded.set(v, { x: 7 + x, y: 3 + y * Math.cos(0.87), z: 2 + y * Math.sin(0.87) });
    };
    polyVerts.forEach((v, i) => put(v, R, ((2 * Math.PI) / n) * i));
    apexVerts.forEach((v, i) => put(v, R * Math.cos(Math.PI / n) + Math.sqrt(3) / 2, ((2 * Math.PI) / n) * (i + 0.5)));
    const model = buildStripModel(g, w.model);
    const state = reconcileStripState(w.model, w.state, model, seeded, params);
    return { g, w: { model, state }, baseEnds, polyVerts, apexVerts };
  }

  test("one pair puts the piece down tip to tip, the same side up", () => {
    const { g, w, baseEnds, apexVerts } = withLoose();
    const base = baseEnds.map((v) => P(w, v));
    // the length of every segment of every strip
    const segments = () => {
      const out = [];
      for (const st of w.state.strips) {
        for (let k = 0; k + 1 < st.nodeCount; k++) {
          const [a, b] = [3 * (st.nodeOffset + k), 3 * (st.nodeOffset + k + 1)];
          out.push(Math.hypot(w.state.position[b] - w.state.position[a], w.state.position[b + 1] - w.state.position[a + 1], w.state.position[b + 2] - w.state.position[a + 2]));
        }
      }
      return out;
    };
    const lengths = segments();
    const pair = [apexVerts[1], baseEnds[3]];
    assert.ok(dist(crossingPosition(w.model, w.state, pair[0]), crossingPosition(w.model, w.state, pair[1])) > 4);
    const brought = bringPieces(g, w.model, w.state, [pair]);
    assert.equal(brought.length, 1);
    assert.deepEqual(brought[0].pairs, [0]);
    assert.equal(brought[0].strips.length, 6);
    const [mine, theirs] = [frame(g, w, pair[0]), frame(g, w, pair[1])];
    assert.ok(Math.hypot(...sub(mine.p, theirs.p)) < 1e-6, "the ends meet");
    assert.ok(dot(mine.normal, theirs.normal) > 0.999, "normals agree");
    assert.ok(dot(mine.tip, theirs.tip) < -0.999, "tips point at each other");
    // the piece moved as one: every span as long as before; the rest did not move at all
    segments().forEach((length, k) => assert.ok(Math.abs(length - lengths[k]) < 1e-5, `segment ${k}`));
    baseEnds.forEach((v, i) => assert.ok(Math.hypot(...sub(P(w, v), base[i])) < 1e-12));
  });

  test("it is the smaller piece that moves, whichever end is named first", () => {
    const { g, w, baseEnds, polyVerts, apexVerts } = withLoose();
    // grow the loose piece until it is the bigger one
    let grown = w;
    for (const v of polyVerts.slice(0, 2)) grown = place(g, grown, v, 6);
    const mine = P(grown, apexVerts[3]);
    const brought = bringPieces(g, grown.model, grown.state, [[apexVerts[3], baseEnds[0]]]);
    assert.equal(brought.length, 1);
    assert.equal(brought[0].strips.length, 6); // the seed hexagon's strips
    assert.ok(Math.hypot(...sub(P(grown, apexVerts[3]), mine)) < 1e-12, "the grown piece stayed");
    assert.ok(Math.hypot(...sub(P(grown, baseEnds[0]), mine)) < 1e-6, "the seed came to it");
  });

  test("three pairs set a cap between three ends that are further apart than its own", () => {
    const { g, w, baseEnds, apexVerts } = withLoose();
    // a wider base: three more hexagons on the seed, so its far ends are out of the cap's reach
    let wide = w;
    for (const v of [0, 2, 4].map((i) => g.boundaries[0].filter((x) => g.faceCount(x) === 3)[i])) wide = place(g, wide, v, 6);
    const piece = g.pieces();
    const ends = g.apexVertices().filter((v) => piece.get(v) === piece.get(baseEnds[0]));
    // three base ends about 120 degrees apart, furthest out
    const far = ends.map((v) => ({ v, r: Math.hypot(...P(wide, v)), a: Math.atan2(P(wide, v)[1], P(wide, v)[0]) })).sort((x, y) => y.r - x.r);
    const pick = [far[0]];
    for (const turn of [(2 * Math.PI) / 3, (4 * Math.PI) / 3]) {
      const near = (f) => Math.abs(Math.atan2(Math.sin(f.a - far[0].a - turn), Math.cos(f.a - far[0].a - turn)));
      pick.push(far.filter((f) => !pick.includes(f)).sort((x, y) => near(x) - near(y))[0]);
    }
    const tips = [0, 2, 4].map((i) => apexVerts[i]);
    // either way round the three may go; take the one the join allows and that fits closer
    const tryOrder = (order) => {
      const pairs = tips.map((t, i) => [t, pick[order[i]].v]);
      if (g.joinApexes(pairs, true).error) return null;
      const copy = { model: wide.model, state: { ...wide.state, position: wide.state.position.slice(), width: wide.state.width.slice(), prev: wide.state.prev.slice() } };
      return { pairs, copy };
    };
    const option = tryOrder([0, 1, 2]) || tryOrder([0, 2, 1]);
    assert.ok(option, "a way to pair them");
    const before = option.pairs.map(([a, b]) => Math.hypot(...sub(P(wide, a), P(wide, b))));
    const brought = bringPieces(g, wide.model, wide.state, option.pairs);
    assert.equal(brought.length, 1);
    assert.deepEqual(brought[0].pairs, [0, 1, 2]);
    const after = option.pairs.map(([a, b]) => Math.hypot(...sub(P(wide, a), P(wide, b))));
    // it cannot reach all three, so it sits between them: every gap much smaller than it was, none closed at the others' cost
    after.forEach((gap, i) => assert.ok(gap < 0.6 * before[i], `gap ${i}: ${before[i]} -> ${gap}`));
    assert.ok(Math.max(...after) - Math.min(...after) < 1.5, `gaps ${after}`);
  });

  test("ends on one piece move nothing", () => {
    const { g, w, baseEnds } = withLoose();
    const before = w.state.position.slice();
    assert.deepEqual(bringPieces(g, w.model, w.state, [[baseEnds[0], baseEnds[3]]]), []);
    assert.deepEqual(w.state.position, before);
  });
});
