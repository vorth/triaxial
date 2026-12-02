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
import { reconcileStripState, punchStripState } from "./stripState.js";
import { DEFAULT_RAPIER_PARAMS as rapierParams, initRapier, createWeave, stepWeave, disposeWeave } from "./rapierWeave.js";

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
