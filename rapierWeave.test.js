// rapierWeave.test.js
// Run with: node --test
//
// Strip mechanics on Rapier (rapierWeave.js), on meshes grown from the seed
// hexagon: inextensible strips, pinned crossings with fixed over/under, and
// rebuilding the world across edits.

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { WeaveGraph } from "./weaveGraph.js";
import { DEFAULT_STRIP_PARAMS as params, buildStripModel, crossingPosition, stripPointAt } from "./strips.js";
import { seedPlacementPositions } from "./seeding.js";
import { reconcileStripState, punchStripState, joinTies, joinGuides, bringPieces } from "./stripState.js";
import {
  DEFAULT_RAPIER_PARAMS as rapierParams,
  initRapier,
  createWeave,
  stepWeave,
  disposeWeave,
  startPull,
  pullProgress,
  endPull,
} from "./rapierWeave.js";

before(() => initRapier());

// ---- shared helpers ---------------------------------------------------

// A flat unit-edge n-gon with equilateral boundary triangles, as main.js
// lays out a new design.
function seed(n = 6) {
  const g = new WeaveGraph();
  const { polyVerts, apexVerts } = g.seedPolygon(n);
  const seeded = new Map();
  const polyR = 1 / (2 * Math.sin(Math.PI / n));
  for (let i = 0; i < n; i++) {
    const a = ((2 * Math.PI) / n) * i - Math.PI / 2;
    seeded.set(polyVerts[i], { x: polyR * Math.cos(a), y: polyR * Math.sin(a), z: 0 });
  }
  const apexR = polyR * Math.cos(Math.PI / n) + Math.sqrt(3) / 2;
  for (let i = 0; i < n; i++) {
    const a = ((2 * Math.PI) / n) * i - Math.PI / 2 + Math.PI / n;
    seeded.set(apexVerts[i], { x: apexR * Math.cos(a), y: apexR * Math.sin(a), z: 0 });
  }
  const model = buildStripModel(g);
  const state = reconcileStripState(null, null, model, seeded, params);
  return { g, w: { model, state, weave: createWeave(model, state, rapierParams, params) } };
}

// Place, reconcile and rebuild the world, as main.js does.
function place(g, w, v, n) {
  const record = g.placePolygon(v, n);
  if (!record) return w;
  const seeded = new Map();
  if (record.kind !== "close") {
    const chain = record.kind === "fuse" ? [record.u, ...record.siteVerts] : [record.u, ...record.siteVerts, record.w];
    const known = chain.map((id) => crossingPosition(w.model, w.state, id));
    const { mid, apex } = seedPlacementPositions(known, record.midVerts.length, record.apexVerts.length);
    record.midVerts.forEach((id, i) => seeded.set(id, mid[i]));
    record.apexVerts.forEach((id, i) => seeded.set(id, apex[i]));
  }
  const model = buildStripModel(g, w.model);
  const state = reconcileStripState(w.model, w.state, model, seeded, params);
  disposeWeave(w.weave);
  return { model, state, weave: createWeave(model, state, rapierParams, params) };
}

function session(g, w, polygons, frames) {
  polygons.forEach((n, i) => {
    const c = g.concaveVertices();
    w = place(g, w, c[(i * 7) % c.length], n);
    run(w, frames);
  });
  return w;
}

function run(w, frames) {
  for (let f = 0; f < frames; f++) stepWeave(w.weave, rapierParams);
}

function measure(w) {
  const { model, state } = w;
  const x = state.position;
  let stretch = 0;
  let finite = true;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (const st of state.strips) {
    const m = st.nodeCount;
    const segs = st.closed ? m : m - 1;
    for (let i = 0; i < segs; i++) {
      const a = 3 * (st.nodeOffset + i);
      const b = 3 * (st.nodeOffset + ((i + 1) % m));
      stretch = Math.max(stretch, Math.abs(Math.hypot(x[b] - x[a], x[b + 1] - x[a + 1], x[b + 2] - x[a + 2]) - st.h) / st.h);
    }
    for (let k = 0; k < 3 * m; k++) finite &&= Number.isFinite(x[3 * st.nodeOffset + k]);
    for (let k = 0; k < m; k++) {
      zMin = Math.min(zMin, x[3 * (st.nodeOffset + k) + 2]);
      zMax = Math.max(zMax, x[3 * (st.nodeOffset + k) + 2]);
    }
  }
  const spans = [];
  for (const key of model.spanIndex.keys()) {
    const [a, b] = key.split("_").map(Number);
    const pa = crossingPosition(model, state, a);
    const pb = crossingPosition(model, state, b);
    spans.push(Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z));
  }
  return { stretch, finite, zMin, zMax, spanMin: Math.min(...spans), spanMax: Math.max(...spans) };
}

// Crossings whose two passes have swapped sides relative to the over/under
// the reconciled state was built with (contactSign, about n = tA x tB).
function flippedCrossings(w) {
  const { model, state } = w;
  let flipped = 0;
  const tangent = (pass, s) => {
    const p0 = stripPointAt(state, pass.strip, s - 0.05);
    const p1 = stripPointAt(state, pass.strip, s + 0.05);
    return [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  };
  for (const c of model.crossings.values()) {
    if (c.passes.length !== 2) continue;
    const [sA, sB] = [state.passS[2 * c.index], state.passS[2 * c.index + 1]];
    const pA = stripPointAt(state, c.passes[0].strip, sA);
    const pB = stripPointAt(state, c.passes[1].strip, sB);
    const tA = tangent(c.passes[0], sA);
    const tB = tangent(c.passes[1], sB);
    const n = [tA[1] * tB[2] - tA[2] * tB[1], tA[2] * tB[0] - tA[0] * tB[2], tA[0] * tB[1] - tA[1] * tB[0]];
    const d = (pA[0] - pB[0]) * n[0] + (pA[1] - pB[1]) * n[1] + (pA[2] - pB[2]) * n[2];
    if (Math.sign(d) !== state.contactSign[c.index]) flipped++;
  }
  return flipped;
}

// Largest twist (degrees) between neighbouring plates of any strip: the
// rotation of the width vector about the strip direction across a joint.
function maxTwist(w) {
  const { state } = w;
  const x = state.position;
  const wd = state.width;
  let worst = 0;
  for (const st of state.strips) {
    const m = st.nodeCount;
    const segs = st.closed ? m : m - 1;
    const tangent = (j) => {
      const a = 3 * (st.nodeOffset + j);
      const b = 3 * (st.nodeOffset + ((j + 1) % m));
      const t = [x[b] - x[a], x[b + 1] - x[a + 1], x[b + 2] - x[a + 2]];
      const len = Math.hypot(t[0], t[1], t[2]) || 1;
      return t.map((v) => v / len);
    };
    const width = (j) => [wd[3 * (st.nodeOffset + j)], wd[3 * (st.nodeOffset + j) + 1], wd[3 * (st.nodeOffset + j) + 2]];
    for (let j = 0; j < (st.closed ? segs : segs - 1); j++) {
      const x1 = width(j);
      const t1 = tangent(j);
      const x2 = width((j + 1) % segs);
      const z1 = [x1[1] * t1[2] - x1[2] * t1[1], x1[2] * t1[0] - x1[0] * t1[2], x1[0] * t1[1] - x1[1] * t1[0]];
      const sin = -(x2[0] * z1[0] + x2[1] * z1[1] + x2[2] * z1[2]);
      const cos = x2[0] * x1[0] + x2[1] * x1[1] + x2[2] * x1[2];
      worst = Math.max(worst, Math.abs(Math.atan2(sin, cos)));
    }
  }
  return (worst * 180) / Math.PI;
}

// How far a cell's middle stands off the middle of the crossings one step
// out, along the cell's own normal. The normal's direction comes from the
// cell's vertex order, so the number survives any rigid motion of the weave
// and changes sign when the cell is mirrored.
function bump(g, w, poly) {
  const at = (v) => {
    const p = crossingPosition(w.model, w.state, v);
    return [p.x, p.y, p.z];
  };
  const mean = (pts) => pts.reduce((m, p) => [m[0] + p[0] / pts.length, m[1] + p[1] / pts.length, m[2] + p[2] / pts.length], [0, 0, 0]);
  const pts = poly.verts.map(at);
  const n = [0, 0, 0];
  pts.forEach((p, i) => {
    const q = pts[(i + 1) % pts.length];
    n[0] += (p[1] - q[1]) * (p[2] + q[2]);
    n[1] += (p[2] - q[2]) * (p[0] + q[0]);
    n[2] += (p[0] - q[0]) * (p[1] + q[1]);
  });
  const len = Math.hypot(n[0], n[1], n[2]);
  const inside = new Set(poly.verts);
  const ring = new Set();
  for (const [a, b] of g.edges()) {
    if (inside.has(a) && !inside.has(b)) ring.add(b);
    if (inside.has(b) && !inside.has(a)) ring.add(a);
  }
  const c = mean(pts);
  const r = mean([...ring].map(at));
  return ((c[0] - r[0]) * n[0] + (c[1] - r[1]) * n[1] + (c[2] - r[2]) * n[2]) / len;
}

// Middle of a cell, as main.js gives it to a punch.
function cellCenter(w, poly) {
  const c = { x: 0, y: 0, z: 0 };
  for (const v of poly.verts) {
    const p = crossingPosition(w.model, w.state, v);
    c.x += p.x / poly.verts.length;
    c.y += p.y / poly.verts.length;
    c.z += p.z / poly.verts.length;
  }
  return c;
}

// Punch a cell and rebuild the world, as main.js does.
function punch(w, poly, radius = rapierParams.punchRadius) {
  const moved = punchStripState(w.state, cellCenter(w, poly), radius);
  disposeWeave(w.weave);
  w.weave = createWeave(w.model, w.state, rapierParams, params);
  return moved;
}

// A hexagon ringed by six more, then the given cells, each placed on the
// target nearest the middle and given time to relax.
function patch(extra) {
  let { g, w } = seed();
  for (const n of [6, 6, 6, 6, 6, 6, ...extra]) {
    let best = null;
    let bestD = Infinity;
    for (const v of g.placementTargets()) {
      const p = crossingPosition(w.model, w.state, v);
      const d = Math.hypot(p.x, p.y, p.z);
      if (d < bestD) {
        bestD = d;
        best = v;
      }
    }
    w = place(g, w, best, n);
    run(w, 200);
  }
  run(w, 600);
  return { g, w };
}

// ---- tests ----------------------------------------------------------------

describe("rapier weave", () => {
  test("the flat seed stays at rest with unit spans", () => {
    const { w } = seed();
    run(w, 120);
    const m = measure(w);
    assert.ok(m.finite);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    // over/under alone spans one thickness; allow as much again for curl
    assert.ok(m.zMax - m.zMin < 2 * params.thickness, `z extent ${m.zMax - m.zMin}`);
    assert.ok(m.spanMin > 0.99 && m.spanMax < 1.01, `spans ${m.spanMin}..${m.spanMax}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("a grown hexagonal mesh keeps strips inextensible and spans at unit length", () => {
    let { g, w } = seed();
    w = session(g, w, [6, 6, 6, 6, 6, 6], 60);
    run(w, 120);
    const m = measure(w);
    assert.ok(m.finite);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    assert.ok(m.spanMin > 0.99 && m.spanMax < 1.01, `spans ${m.spanMin}..${m.spanMax}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("a pentagon session stays finite, inextensible and woven", () => {
    let { g, w } = seed();
    w = session(g, w, [6, 6, 6, 6, 6, 6, 5, 6, 6, 6], 60);
    run(w, 300);
    const m = measure(w);
    assert.ok(m.finite);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    // spans are unit material between pinned crossings: the chord can only
    // shorten where a strip curls
    assert.ok(m.spanMax < 1.01, `longest span ${m.spanMax}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("new spans get unit material length whatever the seeded geometry", () => {
    let { g, w } = seed();
    w = session(g, w, [5], 0);
    const { model, state } = w;
    for (const s of model.strips) {
      const n = s.verts.length;
      const spans = s.closed ? n : n - 1;
      for (let i = 0; i < spans; i++) {
        const slot = (v, index) => {
          const c = model.crossings.get(v);
          return 2 * c.index + c.passes.findIndex((p) => p.strip === s.id && p.index === index);
        };
        let ds = state.passS[slot(s.verts[(i + 1) % n], (i + 1) % n)] - state.passS[slot(s.verts[i], i)];
        if (ds < 0) ds += state.strips[s.id].length;
        assert.ok(Math.abs(ds - params.edgeLength) < 1e-9, `strip ${s.id} span ${i}: ${ds}`);
      }
    }
    disposeWeave(w.weave);
  });

  test("rebuilding the world from its own state moves nothing", () => {
    let { g, w } = seed();
    w = session(g, w, [6, 6, 5], 60);
    const before = Float32Array.from(w.state.position);
    disposeWeave(w.weave);
    w.weave = createWeave(w.model, w.state, rapierParams, params);
    let moved = 0;
    for (let k = 0; k < before.length; k++) moved = Math.max(moved, Math.abs(w.state.position[k] - before[k]));
    assert.ok(moved < 0.01, `moved ${moved}`);
    disposeWeave(w.weave);
  });

  test("a rebuilt world starts where its state is, then eases to unit plates", () => {
    let { g, w } = seed();
    // a pentagon in the flat hexagonal mesh: the seeded spans are not a
    // unit long and swerve, so the state breaks the strip constraints
    w = place(g, w, g.concaveVertices()[0], 5);
    assert.ok(measure(w).stretch > 0.05, "the seeded state should be stretched");
    const start = Float32Array.from(w.state.position);
    run(w, 1);
    let moved = 0;
    for (let k = 0; k < start.length; k++) moved = Math.max(moved, Math.abs(w.state.position[k] - start[k]));
    // without easing the first step closes every gap at once (0.07 here)
    assert.ok(moved < 0.02, `first step moved ${moved}`);
    run(w, rapierParams.easeFrames + 60);
    assert.ok(measure(w).stretch < 0.005, `stretch ${measure(w).stretch}`);
    disposeWeave(w.weave);
  });

  test("a pentagon domes the mesh without twisting its strips", () => {
    let { g, w } = seed();
    w = place(g, w, g.concaveVertices()[0], 5);
    let peak = 0;
    for (let f = 0; f < 400; f++) {
      run(w, 1);
      peak = Math.max(peak, maxTwist(w));
    }
    const m = measure(w);
    assert.ok(m.zMax - m.zMin > 0.5, `z extent ${m.zMax - m.zMin}`);
    // degrees per strip joint: 15 on the way and 4 at rest, against 34 and 6
    // with twist as soft as curl and no easing
    assert.ok(peak < 25, `peak twist ${peak}`);
    assert.ok(maxTwist(w) < 8, `twist at rest ${maxTwist(w)}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("placements on a mesh that has left the plane don't wring the strips", () => {
    let { g, w } = seed();
    let peak = 0;
    [6, 6, 6, 5, 6, 6, 5, 6, 5, 6, 6, 5].forEach((n, i) => {
      const c = g.concaveVertices();
      w = place(g, w, c[(i * 7) % c.length], n);
      for (let f = 0; f < 60; f++) {
        run(w, 1);
        peak = Math.max(peak, maxTwist(w));
      }
    });
    run(w, 300);
    // 28 on the way and 18 at rest; this session used to reach 123 and
    // come to rest at 47, with whole spans wrung through 150 degrees
    assert.ok(peak < 45, `peak twist ${peak}`);
    assert.ok(maxTwist(w) < 30, `twist at rest ${maxTwist(w)}`);
    assert.ok(measure(w).stretch < 0.005, `stretch ${measure(w).stretch}`);
    disposeWeave(w.weave);
  });

  test("every starting polygon settles finite, inextensible and woven", () => {
    for (const n of [3, 4, 5, 7, 8]) {
      const { w } = seed(n);
      run(w, 400);
      const m = measure(w);
      assert.ok(m.finite, `${n}-gon`);
      assert.ok(m.stretch < 0.005, `${n}-gon stretch ${m.stretch}`);
      // only a hexagon's strips run straight in the plane (the angle at a
      // crossing is 240 - 360/n degrees), so any other seed has to dome
      assert.ok(m.zMax - m.zMin > 0.5, `${n}-gon z extent ${m.zMax - m.zMin}`);
      assert.equal(flippedCrossings(w), 0, `${n}-gon`);
      disposeWeave(w.weave);
    }
  });

  test("a prism built from a triangle is one closed strip that stays woven", () => {
    let { g, w } = seed(3);
    run(w, 200);
    // squares on sites of 1, 2 and 3 vertices (normal, joinEdge, fuse), then
    // the closing triangle
    for (const [n, k] of [
      [4, 1],
      [4, 2],
      [4, 3],
      [3, 0],
    ]) {
      const v = g.placementTargets().find((t) => !k || g.nestingSiteAt(t).siteVerts.length === k);
      const before = w;
      w = place(g, w, v, n);
      assert.notEqual(w, before, `placing the ${n}-gon`);
      run(w, 300);
    }
    assert.equal(g.boundary.length, 0);
    assert.deepEqual(
      w.model.strips.map((s) => [s.closed, s.edgeKeys.length]),
      [[true, 18]],
    );
    assert.ok(Math.abs(w.state.strips[0].length - 18) < 1e-9, `strip length ${w.state.strips[0].length}`);
    run(w, 600);
    const m = measure(w);
    assert.ok(m.finite);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    assert.ok(m.spanMax < 1.01, `longest span ${m.spanMax}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });
});

describe("punch", () => {
  test("a punched pentagon curls the other way and stays there", () => {
    const { g, w } = patch([6, 5, 6, 6]);
    const cell = [...g.polygons.values()].find((p) => p.verts.length === 5);
    const before = bump(g, w, cell);
    assert.ok(Math.abs(before) > 0.3, `the pentagon should stand off its ring: ${before}`);

    assert.ok(punch(w, cell) > 50);
    const mirrored = bump(g, w, cell);
    assert.ok(mirrored * before < 0 && Math.abs(mirrored + before) < 0.1, `mirrored at once: ${before} -> ${mirrored}`);

    run(w, 1500); // 25 seconds: long enough to pop back if it were going to
    const after = bump(g, w, cell);
    assert.ok(Math.abs(after + before) < 0.1, `still mirrored: ${before} -> ${after}`);
    const m = measure(w);
    assert.ok(m.finite);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    assert.equal(flippedCrossings(w), 0);

    // and back again
    punch(w, cell);
    run(w, 900);
    assert.ok(Math.abs(bump(g, w, cell) - before) < 0.1, `punched back: ${bump(g, w, cell)}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("a heptagon's saddle swaps its ups and downs", () => {
    const { g, w } = patch([6, 7, 6, 6]);
    const cell = [...g.polygons.values()].find((p) => p.verts.length === 7);
    // heights of the cell's vertices over its own mean plane, along its normal
    const heights = () => {
      const pts = cell.verts.map((v) => crossingPosition(w.model, w.state, v));
      const c = cellCenter(w, cell);
      const n = [0, 0, 0];
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        n[0] += (p.y - q.y) * (p.z + q.z);
        n[1] += (p.z - q.z) * (p.x + q.x);
        n[2] += (p.x - q.x) * (p.y + q.y);
      });
      const len = Math.hypot(n[0], n[1], n[2]);
      return pts.map((p) => ((p.x - c.x) * n[0] + (p.y - c.y) * n[1] + (p.z - c.z) * n[2]) / len);
    };
    const correlation = (a, b) => {
      let ab = 0;
      let aa = 0;
      let bb = 0;
      a.forEach((x, i) => {
        ab += x * b[i];
        aa += x * x;
        bb += b[i] * b[i];
      });
      return ab / Math.sqrt(aa * bb);
    };
    const before = heights();
    assert.ok(Math.max(...before) - Math.min(...before) > 0.1, "the heptagon should be a saddle");
    punch(w, cell);
    run(w, 1500);
    const c = correlation(before, heights());
    assert.ok(c < -0.7, `saddle pattern against the original: ${c}`);
    assert.ok(measure(w).stretch < 0.005);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("a weave that fits inside the radius is mirrored whole, exactly", () => {
    const { w } = seed(5);
    run(w, 400);
    const { state } = w;
    const lengths = () => {
      const out = [];
      for (const st of state.strips) {
        for (let k = 0; k + 1 < st.nodeCount; k++) {
          const o = 3 * (st.nodeOffset + k);
          out.push(Math.hypot(state.position[o + 3] - state.position[o], state.position[o + 4] - state.position[o + 1], state.position[o + 5] - state.position[o + 2]));
        }
      }
      return out;
    };
    const before = lengths();
    const start = Float32Array.from(state.position);
    const moved = punchStripState(state, { x: 0, y: 0, z: 0 }, 50);
    assert.equal(moved, state.position.length / 3);
    lengths().forEach((d, i) => assert.ok(Math.abs(d - before[i]) < 1e-5, `segment ${i}`));
    let shift = 0;
    for (let k = 0; k < start.length; k++) shift = Math.max(shift, Math.abs(state.position[k] - start[k]));
    assert.ok(shift > 0.3, `the dome should have moved: ${shift}`);
    for (let k = 0; k < state.width.length; k += 3) {
      assert.ok(Math.abs(Math.hypot(state.width[k], state.width[k + 1], state.width[k + 2]) - 1) < 1e-5);
    }
    disposeWeave(w.weave);
  });

  test("nothing within reach means nothing moves", () => {
    const { w } = seed();
    const start = Float32Array.from(w.state.position);
    assert.equal(punchStripState(w.state, { x: 100, y: 0, z: 0 }, 3), 0);
    assert.deepEqual(w.state.position, start);
    disposeWeave(w.weave);
  });

  test("a flat patch has nothing to turn over", () => {
    const { w } = patch([]);
    const start = Float32Array.from(w.state.position);
    punchStripState(w.state, { x: 0, y: 0, z: 0 }, 3);
    let shift = 0;
    for (let k = 0; k < start.length; k++) shift = Math.max(shift, Math.abs(w.state.position[k] - start[k]));
    // only the over/under offsets, one thickness, are there to mirror
    assert.ok(shift < 2.5 * params.thickness, `moved ${shift}`);
    disposeWeave(w.weave);
  });
});

// Material length of every span (the strip between two neighbouring
// crossings), by edge key.
function spanMaterial(w) {
  const { model, state } = w;
  const out = new Map();
  for (const s of model.strips) {
    const n = s.verts.length;
    const slot = (index) => {
      const c = model.crossings.get(s.verts[index]);
      return 2 * c.index + c.passes.findIndex((p) => p.strip === s.id && p.index === index);
    };
    s.edgeKeys.forEach((key, i) => {
      let ds = state.passS[slot((i + 1) % n)] - state.passS[slot(i)];
      if (ds < 0) ds += state.strips[s.id].length;
      out.set(key, ds);
    });
  }
  return out;
}

// Resize a cell and rebuild strips and world from the current ones, as
// main.js does.
function resize(g, w, polygonId, size) {
  g.setPolygonSize(polygonId, size);
  const model = buildStripModel(g, w.model);
  const state = reconcileStripState(w.model, w.state, model, new Map(), params);
  disposeWeave(w.weave);
  return { model, state, weave: createWeave(model, state, rapierParams, params) };
}

describe("cell sizes", () => {
  const edgeKeysOf = (poly) => poly.verts.map((a, i) => {
    const b = poly.verts[(i + 1) % poly.verts.length];
    return a < b ? a + "_" + b : b + "_" + a;
  });

  test("a resized cell's spans get that much material, and only they do", () => {
    let { g, w } = patch([]);
    const centre = [...g.polygons.values()][0];
    const own = new Set(edgeKeysOf(centre));
    const crossings = new Map([...w.model.crossings.keys()].map((v) => [v, crossingPosition(w.model, w.state, v)]));

    w = resize(g, w, centre.id, 1.3);
    for (const [key, ds] of spanMaterial(w)) {
      const want = own.has(key) ? 1.3 : 1;
      assert.ok(Math.abs(ds - want) < 1e-9, `span ${key}: ${ds}, wanted ${want}`);
    }
    // nothing has moved yet: the extra material lies along the old curves
    // (resampling a gently curved strip shifts a crossing by a few
    // thousandths at most)
    let shift = 0;
    for (const [v, before] of crossings) {
      const p = crossingPosition(w.model, w.state, v);
      shift = Math.max(shift, Math.hypot(p.x - before.x, p.y - before.y, p.z - before.z));
    }
    assert.ok(shift < 0.01, `crossings moved ${shift}`);

    run(w, 900);
    const m = measure(w);
    assert.ok(m.finite);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    assert.equal(flippedCrossings(w), 0);
    // the cell's sides have grown (they also curl, so not by the full 30%)
    for (let i = 0; i < 6; i++) {
      const a = crossingPosition(w.model, w.state, centre.verts[i]);
      const b = crossingPosition(w.model, w.state, centre.verts[(i + 1) % 6]);
      const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      assert.ok(d > 1.15 && d < 1.3 + 1e-3, `side ${i}: ${d}`);
    }
    disposeWeave(w.weave);
  });

  test("growing then shrinking back returns a flat patch with unit spans", () => {
    let { g, w } = patch([]);
    const centre = [...g.polygons.values()][0];
    for (const size of [1.21, 0.75, 1]) {
      w = resize(g, w, centre.id, size);
      run(w, 600);
    }
    for (const [key, ds] of spanMaterial(w)) assert.ok(Math.abs(ds - 1) < 1e-9, `span ${key}: ${ds}`);
    const m = measure(w);
    assert.ok(m.stretch < 0.005, `stretch ${m.stretch}`);
    assert.ok(m.spanMin > 0.98 && m.spanMax < 1.01, `spans ${m.spanMin}..${m.spanMax}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });

  test("a cell placed next to a resized one starts at unit size", () => {
    let { g, w } = patch([]);
    const centre = [...g.polygons.values()][0];
    w = resize(g, w, centre.id, 0.8);
    run(w, 300);
    const before = new Set(g.polygons.keys());
    w = place(g, w, g.placementTargets()[0], 5);
    const added = [...g.polygons.values()].find((p) => !before.has(p.id));
    const fresh = new Set(edgeKeysOf(added));
    const own = new Set(edgeKeysOf(centre));
    for (const [key, ds] of spanMaterial(w)) {
      if (fresh.has(key)) assert.ok(Math.abs(ds - 1) < 1e-9, `new span ${key}: ${ds}`);
      if (own.has(key)) assert.ok(Math.abs(ds - 0.8) < 1e-9, `resized span ${key}: ${ds}`);
    }
    disposeWeave(w.weave);
  });

  test("a document with sizes rebuilds from scratch with the same span lengths", () => {
    let { g, w } = patch([5]);
    const pent = [...g.polygons.values()].find((p) => p.verts.length === 5);
    w = resize(g, w, pent.id, 1.4);
    run(w, 600);
    // what main.js saves: the graph and every crossing's position
    const positions = new Map([...w.model.crossings.keys()].map((v) => [v, crossingPosition(w.model, w.state, v)]));
    const h = new WeaveGraph();
    h.loadJSON(JSON.parse(JSON.stringify(g.toJSON())));
    const model = buildStripModel(h);
    const state = reconcileStripState(null, null, model, positions, params);
    const reopened = { model, state, weave: createWeave(model, state, rapierParams, params) };
    const want = spanMaterial(w);
    for (const [key, ds] of spanMaterial(reopened)) assert.ok(Math.abs(ds - want.get(key)) < 1e-9, `span ${key}: ${ds} vs ${want.get(key)}`);
    run(reopened, 300);
    assert.ok(measure(reopened).stretch < 0.005);
    assert.equal(flippedCrossings(reopened), 0);
    disposeWeave(w.weave);
    disposeWeave(reopened.weave);
  });
});

// ---- joining strip ends -----------------------------------------------------

// A flat row of hexagons along x.
function row(count) {
  let { g, w } = seed();
  run(w, 60);
  for (let i = 1; i < count; i++) {
    let best = null;
    let bestScore = -Infinity;
    for (const v of g.placementTargets()) {
      const p = crossingPosition(w.model, w.state, v);
      const score = p.x - 0.3 * Math.abs(p.y);
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    w = place(g, w, best, 6);
    run(w, 150);
  }
  run(w, 400);
  return { g, w };
}

// The two pairs of strip ends, as far apart as they come, whose joining
// rolls the row into a ring: one new hexagon between them, two rims.
function ringSeam(g, w) {
  const loop = g.boundary;
  const ends = loop.filter((v) => g.faceCount(v) === 1);
  const m = ends.length;
  const gap = ([u, v]) => {
    const [p, q] = [crossingPosition(w.model, w.state, u), crossingPosition(w.model, w.state, v)];
    return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
  };
  let best = null;
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      const pairs = [
        [ends[i], ends[j]],
        [ends[(i + 1) % m], ends[(j - 1 + m) % m]],
      ];
      if (new Set(pairs.flat()).size !== 4) continue;
      const copy = new WeaveGraph();
      copy.loadJSON(JSON.parse(JSON.stringify(g.toJSON())));
      const result = copy.joinApexes(pairs);
      if (result.error || result.polygonIds.length !== 1 || copy.boundaries.length !== 2) continue;
      if (copy.polygons.get(result.polygonIds[0]).verts.length !== 6) continue;
      const far = Math.min(...pairs.map(gap));
      if (!best || far > best.far) best = { pairs, far };
    }
  }
  return best;
}

// As main.js joins: guide the ends round and pull them together until the
// ropes are in and the ends have met, take the ropes off, weld, reconcile
// (telling it which vertices were merged), rebuild the world. `during` is
// called after every step.
function pullTogether(g, w, pairs, during = () => {}) {
  const ties = joinTies(g, w.model, w.state, pairs, 0.25);
  startPull(w.weave, ties, params.thickness, joinGuides(g, w.model, w.state, pairs));
  const tolerance = 2.5 * params.thickness;
  let frames = 0;
  let waited = 0;
  let progress = pullProgress(w.weave);
  // the pull paces itself, so it may take more steps than `progress.frames`
  while (!(progress.arrived && progress.maxGap <= tolerance) && frames < 20 * progress.frames && waited < 240) {
    stepWeave(w.weave, rapierParams);
    progress = pullProgress(w.weave);
    frames++;
    if (progress.arrived) waited++;
    during(frames, progress);
  }
  return { frames, progress, tolerance };
}

// How many times one closed line of points winds through another (the
// Gauss linking number, by the solid angles of pairs of segments). The two
// rims of a band rolled into a ring are not linked; every full twist in the
// band links them once more.
function linkingNumber(A, B) {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = (a) => {
    const l = Math.hypot(...a) || 1;
    return a.map((x) => x / l);
  };
  const asin = (x) => Math.asin(Math.max(-1, Math.min(1, x)));
  let sum = 0;
  for (let i = 0; i < A.length; i++) {
    for (let j = 0; j < B.length; j++) {
      const [a, b, c, d] = [A[i], A[(i + 1) % A.length], B[j], B[(j + 1) % B.length]];
      const [r13, r14, r23, r24] = [sub(c, a), sub(d, a), sub(c, b), sub(d, b)];
      const n = [unit(cross(r13, r14)), unit(cross(r14, r24)), unit(cross(r24, r23)), unit(cross(r23, r13))];
      const omega = asin(dot(n[0], n[1])) + asin(dot(n[1], n[2])) + asin(dot(n[2], n[3])) + asin(dot(n[3], n[0]));
      sum += omega * Math.sign(dot(cross(sub(d, c), sub(b, a)), r13));
    }
  }
  return sum / (4 * Math.PI);
}

// The sharpest bend between neighbouring segments of any strip, in degrees.
function sharpestBend(w) {
  const { state } = w;
  let worst = 0;
  for (const st of state.strips) {
    const P = (k) => [0, 1, 2].map((d) => state.position[3 * (st.nodeOffset + k) + d]);
    for (let k = 1; k + 1 < st.nodeCount; k++) {
      const [a, b, c] = [P(k - 1), P(k), P(k + 1)];
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
      const cos = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (Math.hypot(...u) * Math.hypot(...v));
      worst = Math.max(worst, (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI);
    }
  }
  return worst;
}

function weld(g, w, pairs) {
  endPull(w.weave, rapierParams);
  const result = g.joinApexes(pairs);
  const formerIds = new Map();
  for (const { kept, removed } of result.welds) formerIds.set(kept, [...(formerIds.get(kept) || []), removed]);
  const model = buildStripModel(g, w.model);
  const state = reconcileStripState(w.model, w.state, model, new Map(), params, formerIds);
  disposeWeave(w.weave);
  return { result, w: { model, state, weave: createWeave(model, state, rapierParams, params) } };
}

describe("joining strip ends", () => {
  test("a row of hexagons rolls into a ring when its ends are joined", () => {
    let { g, w } = row(6);
    const seam = ringSeam(g, w);
    assert.ok(seam, "two pairs that roll the row into a ring");
    assert.ok(seam.far > 8, `the ends start far apart: ${seam.far}`);
    assert.ok(measure(w).zMax - measure(w).zMin < 0.5, "the row starts flat");
    const damping = w.weave.plates[0][0].linearDamping();

    // the pull: the ends are turned round to face each other on the way, at
    // a pace the rest of the row can follow, so it never folds sharply
    const ties = joinTies(g, w.model, w.state, seam.pairs, 0.25);
    assert.equal(ties.length, 12);
    let sharpest = 0;
    const pulled = pullTogether(g, w, seam.pairs, () => {
      sharpest = Math.max(sharpest, sharpestBend(w));
    });
    // (measured: 20 degrees; 38 when the ends are only pulled together)
    assert.ok(sharpest < 30, `sharpest bend on the way ${sharpest}`);
    assert.ok(pulled.progress.arrived);
    assert.ok(pulled.progress.maxGap <= pulled.tolerance, `widest gap ${pulled.progress.maxGap}`);
    assert.deepEqual([...pulled.progress.gapByPair.keys()].sort(), [0, 1]);
    assert.equal(stepWeave(w.weave, rapierParams), Infinity, "a weave being pulled never counts as settled");
    assert.ok(w.weave.plates[0][0].linearDamping() < damping, "less damping while pulling");
    const during = measure(w);
    assert.ok(during.finite);
    assert.ok(during.stretch < 0.01, `stretch while pulled ${during.stretch}`);
    assert.equal(flippedCrossings(w), 0);
    const where = new Map([...w.model.crossings.keys()].map((v) => [v, crossingPosition(w.model, w.state, v)]));

    // the weld
    const vertices = g.vertices.size;
    const joined = weld(g, w, seam.pairs);
    w = joined.w;
    assert.equal(g.vertices.size, vertices - 2);
    assert.equal(g.polygons.size, 7);
    assert.equal(g.boundaries.length, 2);
    assert.equal(w.weave.pull, null);
    assert.equal(w.weave.plates[0][0].linearDamping(), damping, "the usual damping is back");
    // nothing jumps: every crossing is where the pull left it
    let moved = 0;
    for (const v of w.model.crossings.keys()) {
      const p = crossingPosition(w.model, w.state, v);
      const q = where.get(v);
      moved = Math.max(moved, Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z));
    }
    assert.ok(moved < 0.1, `a crossing moved ${moved} at the weld`);
    // the strips that were joined kept their material: every span one edge long
    for (const [key, ds] of spanMaterial(w)) assert.ok(Math.abs(ds - 1) < 0.08, `span ${key}: ${ds}`);

    run(w, 900);
    const after = measure(w);
    assert.ok(after.finite);
    assert.ok(after.stretch < 0.005, `stretch ${after.stretch}`);
    assert.equal(flippedCrossings(w), 0);
    assert.ok(maxTwist(w) < 20, `twist ${maxTwist(w)}`);
    assert.ok(after.spanMin > 0.9, `shortest span ${after.spanMin}`);
    assert.ok(after.zMax - after.zMin > 2, "the ring stands up out of the plane");
    // a plain ring: its two rims are not wound through each other, as they
    // would be had the row turned over on the way
    const rims = g.boundaries.map((loop) => loop.map((v) => {
      const p = crossingPosition(w.model, w.state, v);
      return [p.x, p.y, p.z];
    }));
    assert.ok(Math.abs(linkingNumber(rims[0], rims[1])) < 0.1, `rims linked ${linkingNumber(rims[0], rims[1])}`);
    disposeWeave(w.weave);
  });

  test("taking the ropes off without welding lets the weave go", () => {
    const { g, w } = row(3);
    const ends = g.apexVertices();
    const far = (u, v) => {
      const [p, q] = [crossingPosition(w.model, w.state, u), crossingPosition(w.model, w.state, v)];
      return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
    };
    // the two ends furthest apart
    let pair = null;
    for (const u of ends) for (const v of ends) if (u < v && (!pair || far(u, v) > far(...pair))) pair = [u, v];
    const start = far(...pair);
    const damping = w.weave.plates[0][0].linearDamping();
    assert.equal(pullProgress(w.weave), null);
    const joints = w.weave.world.impulseJoints.len();
    assert.ok(startPull(w.weave, joinTies(g, w.model, w.state, [pair], 0.25), params.thickness) > 0);
    for (let f = 0; f < 40; f++) stepWeave(w.weave, rapierParams);
    const progress = pullProgress(w.weave);
    assert.equal(progress.arrived, false);
    assert.ok(w.weave.world.impulseJoints.len() > joints, "ropes hold the ends");
    assert.ok(far(...pair) < start - 0.2, "the ends are on their way");
    endPull(w.weave, rapierParams);
    assert.equal(pullProgress(w.weave), null);
    assert.equal(w.weave.plates[0][0].linearDamping(), damping);
    assert.equal(w.weave.world.impulseJoints.len(), joints, "the ropes are gone");
    run(w, 600);
    const after = measure(w);
    assert.ok(after.finite);
    assert.ok(after.stretch < 0.005);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });
});

// ---- a loose piece joined on ------------------------------------------------

describe("joining a loose piece", () => {
  test("a loose hexagon is brought to the end it is paired with and joined", () => {
    let { g, w } = seed();
    run(w, 60);
    const baseEnds = g.apexVertices();
    // a second hexagon, off to one side and tilted
    const { polyVerts, apexVerts } = g.addPiece(6);
    const seeded = new Map();
    const put = (v, r, a) => seeded.set(v, { x: 6 + r * Math.cos(a), y: 2 + r * Math.sin(a) * Math.cos(0.6), z: 3 + r * Math.sin(a) * Math.sin(0.6) });
    polyVerts.forEach((v, i) => put(v, 1, (Math.PI / 3) * i));
    apexVerts.forEach((v, i) => put(v, Math.sqrt(3), (Math.PI / 3) * (i + 0.5)));
    {
      const model = buildStripModel(g, w.model);
      const state = reconcileStripState(w.model, w.state, model, seeded, params);
      disposeWeave(w.weave);
      w = { model, state, weave: createWeave(model, state, rapierParams, params) };
    }
    run(w, 60);
    assert.equal(new Set(g.pieces().values()).size, 2);

    const pairs = [[apexVerts[0], baseEnds[2]]];
    const far = (pair) => {
      const [p, q] = pair.map((v) => crossingPosition(w.model, w.state, v));
      return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
    };
    assert.ok(far(pairs[0]) > 4);
    // as main.js does: bring the piece, rebuild the world, pull, weld
    assert.equal(bringPieces(g, w.model, w.state, pairs).length, 1);
    disposeWeave(w.weave);
    w.weave = createWeave(w.model, w.state, rapierParams, params);
    assert.ok(far(pairs[0]) < 0.01, "the piece is where it is to be joined");
    const pulled = pullTogether(g, w, pairs);
    assert.ok(pulled.progress.arrived);
    assert.ok(pulled.progress.maxGap <= pulled.tolerance);
    const joined = weld(g, w, pairs);
    w = joined.w;
    assert.equal(new Set(g.pieces().values()).size, 1);
    assert.equal(g.boundaries.length, 1);
    run(w, 600);
    const after = measure(w);
    assert.ok(after.finite);
    assert.ok(after.stretch < 0.005, `stretch ${after.stretch}`);
    assert.equal(flippedCrossings(w), 0);
    assert.ok(maxTwist(w) < 10, `twist ${maxTwist(w)}`);
    // two hexagons tip to tip, lying flat together
    assert.ok(after.spanMin > 0.9);
    disposeWeave(w.weave);
  });
});

// ---- deleting cells -----------------------------------------------------------

// Remove a cell and rebuild the strips and the world, as main.js does.
function remove(g, w, polygonId) {
  assert.ok(g.removePolygon(polygonId));
  const model = buildStripModel(g, w.model);
  const state = reconcileStripState(w.model, w.state, model, new Map(), params);
  disposeWeave(w.weave);
  return { model, state, weave: createWeave(model, state, rapierParams, params) };
}

describe("deleting cells", () => {
  test("a cell from the middle, then two of those round it: nothing left jumps, stretches or flips", () => {
    let { g, w } = patch([]);
    const cells = [...g.polygons.keys()];
    const where = () => new Map([...g.vertices.keys()].map((v) => [v, crossingPosition(w.model, w.state, v)]));
    const check = (before, label) => {
      let jump = 0;
      for (const v of g.vertices.keys()) {
        const p = crossingPosition(w.model, w.state, v);
        const q = before.get(v);
        jump = Math.max(jump, Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z));
      }
      assert.ok(jump < 1e-3, `${label}: a crossing that is still there jumped ${jump}`);
      run(w, 300);
      const m = measure(w);
      assert.ok(m.finite, label);
      assert.ok(m.stretch < 0.005, `${label}: stretch ${m.stretch}`);
      assert.equal(flippedCrossings(w), 0, label);
      assert.ok(m.zMax - m.zMin < 0.6, `${label}: a flat patch stays flat (${m.zMin}..${m.zMax})`);
    };

    // the middle: no strip span goes, the hole is only a boundary now
    let before = where();
    const spans = w.model.spanIndex.size;
    w = remove(g, w, cells[0]);
    assert.equal(w.model.spanIndex.size, spans, "every span is still needed by a cell round the hole");
    assert.equal(g.boundaries.length, 2);
    check(before, "the middle");

    // a petal: its three outer sides go, with their strip ends
    before = where();
    const corners = g.polygons.get(cells[1]).verts.slice();
    w = remove(g, w, cells[1]);
    assert.ok(w.model.spanIndex.size < spans);
    check(before, "a petal");

    // the next one round: the triangle between the two goes too
    before = where();
    const next = cells.slice(2).find((id) => g.polygons.get(id).verts.some((v) => corners.includes(v)));
    assert.ok(next !== undefined, "a petal that shared a corner with the one removed");
    w = remove(g, w, next);
    assert.equal(g.boundaries.length, 1);
    assert.equal(g.polygons.size, 4);
    check(before, "the next petal");
    disposeWeave(w.weave);
  });

  test("the middle of a row of three: the outer two stay where they were, still touching tip to tip", () => {
    let { g, w } = row(3);
    const [first, middle, last] = [...g.polygons.keys()];
    const centre = (id) => cellCenter(w, g.polygons.get(id));
    const before = [centre(first), centre(last)];
    w = remove(g, w, middle);
    // on the inside of the row's bend, a triangle of the first cell and
    // one of the last met at a corner of the middle one. They still do,
    // and two strips still cross there, so it is one piece yet
    assert.equal(new Set(g.pieces().values()).size, 1);
    assert.equal([...g.vertices.keys()].filter((v) => g.faceCount(v) === 2).length, 1);
    assert.equal(g.boundaries.length, 1);
    run(w, 300);
    const after = [centre(first), centre(last)];
    for (const i of [0, 1]) {
      const d = Math.hypot(after[i].x - before[i].x, after[i].y - before[i].y, after[i].z - before[i].z);
      assert.ok(d < 0.1, `cell ${i} drifted ${d}`);
    }
    const m = measure(w);
    assert.ok(m.finite && m.stretch < 0.005, `stretch ${m.stretch}`);
    assert.equal(flippedCrossings(w), 0);
    disposeWeave(w.weave);
  });
});
