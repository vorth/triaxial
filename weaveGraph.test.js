// weaveGraph.test.js
// Run with: node --test
//
// Covers the combinatorial/topological model (weaveGraph.js) and placement
// seeding (seeding.js): placement (normal, joinEdge, fuse, and the
// too-many-vertices failure) and deletion as the exact structural inverse of
// each. Strip mechanics are covered in rapierWeave.test.js.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { WeaveGraph } from "./weaveGraph.js";
import { SeededPositions } from "./testSupport.js";
import { seedPlacementPositions } from "./seeding.js";

// ---- shared helpers ---------------------------------------------------

function seedHex() {
  const g = new WeaveGraph();
  const p = new SeededPositions();
  const { hexVerts, apexVerts } = g.seedHexagon();
  const hexR = 1 / (2 * Math.sin(Math.PI / 6));
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 2;
    p.setPosition(hexVerts[i], hexR * Math.cos(a), hexR * Math.sin(a), 0);
  }
  const apexR = hexR + 0.85;
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 2 + Math.PI / 6;
    p.setPosition(apexVerts[i], apexR * Math.cos(a), apexR * Math.sin(a), (i % 2 ? 1 : -1) * 0.05);
  }
  return { g, p, hexVerts, apexVerts };
}

function place(g, p, v, n) {
  const record = g.placePolygon(v, n);
  if (!record) return null;
  const existingChain =
    record.kind === "fuse" ? [record.u, ...record.siteVerts] : [record.u, ...record.siteVerts, record.w];
  p.seedPlacement(existingChain, record.midVerts, record.apexVerts);
  return record;
}

// Find a nesting site of exactly `size` vertices somewhere on the boundary.
function findNestingSite(g, size) {
  const seen = new Set();
  for (const bv of g.boundary) {
    if (g.vertexKind(bv) === "nesting" && !seen.has(bv)) {
      const site = g.nestingSiteAt(bv);
      for (const sv of site.siteVerts) seen.add(sv);
      if (site.siteVerts.length === size) return site;
    }
  }
  return null;
}

// ---- seed hexagon -------------------------------------------------------

describe("seedHexagon", () => {
  test("creates a hexagon surrounded by 6 triangles with 6 concave targets", () => {
    const g = new WeaveGraph();
    g.seedHexagon();
    assert.equal(g.polygons.size, 1);
    assert.equal(g.triangles.size, 6);
    assert.equal(g.concaveVertices().length, 6);
    assert.equal(g.edges().length, 18);
  });
});

// ---- single-vertex nesting site placement (regression) ------------------

describe("placement on a single-vertex nesting site", () => {
  for (const n of [3, 4, 5, 6, 7]) {
    test(`n=${n} produces a polygon with ${n} vertices`, () => {
      const g = new WeaveGraph();
      g.seedHexagon();
      const v = g.boundary.find((x) => g.vertexKind(x) === "nesting");
      const record = g.placePolygon(v, n);
      assert.ok(record, `placement should succeed for n=${n}`);
      const poly = g.polygons.get(record.polygonId);
      assert.equal(poly.verts.length, n);
    });
  }

  test("n=3 routes through the joinEdge case (triangle special case)", () => {
    const g = new WeaveGraph();
    g.seedHexagon();
    const v = g.boundary.find((x) => g.vertexKind(x) === "nesting");
    const record = g.placePolygon(v, 3);
    assert.equal(record.kind, "joinEdge");
  });

  test("n < 3 fails", () => {
    const g = new WeaveGraph();
    g.seedHexagon();
    const v = g.boundary.find((x) => g.vertexKind(x) === "nesting");
    assert.equal(g.placePolygon(v, 2), null);
  });
});

// ---- multi-vertex nesting sites -----------------------------------------

describe("multi-vertex nesting sites", () => {
  test("placing a hexagon on the seed creates two 2-vertex nesting sites", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    g.placePolygon(hexVerts[0], 6);

    const seen = new Set();
    const siteSizes = [];
    for (const bv of g.boundary) {
      if (g.vertexKind(bv) === "nesting" && !seen.has(bv)) {
        const site = g.nestingSiteAt(bv);
        for (const sv of site.siteVerts) seen.add(sv);
        siteSizes.push(site.siteVerts.length);
      }
    }
    assert.equal(siteSizes.filter((s) => s === 2).length, 2);
    assert.equal(siteSizes.filter((s) => s === 1).length, 6);
  });

  test("clicking either vertex of a 2-vertex site gives the same polygon shape", () => {
    function placeOn(which) {
      const g = new WeaveGraph();
      const { hexVerts } = g.seedHexagon();
      g.placePolygon(hexVerts[0], 6);
      const site = findNestingSite(g, 2);
      const record = g.placePolygon(site.siteVerts[which], 5);
      return g.polygons.get(record.polygonId).verts.length;
    }
    assert.equal(placeOn(0), placeOn(1));
  });

  for (const [n, expectedKind] of [
    [3, "fuse"],
    [4, "joinEdge"],
    [5, "normal"],
    [6, "normal"],
  ]) {
    test(`n=${n} on a 2-vertex site routes through '${expectedKind}'`, () => {
      const g = new WeaveGraph();
      const { hexVerts } = g.seedHexagon();
      g.placePolygon(hexVerts[0], 6);
      const site = findNestingSite(g, 2);
      const record = g.placePolygon(site.siteVerts[0], n);
      assert.ok(record, `placement should succeed for n=${n}`);
      assert.equal(record.kind, expectedKind);
    });
  }

  test("n=2 on a 2-vertex site fails (too many existing vertices)", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    g.placePolygon(hexVerts[0], 6);
    const site = findNestingSite(g, 2);
    assert.equal(g.placePolygon(site.siteVerts[0], 2), null);
  });

  test("fuse case leaves the fused vertex as a new 3-face nesting vertex", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    g.placePolygon(hexVerts[0], 6);
    const site = findNestingSite(g, 2);
    const record = g.placePolygon(site.siteVerts[0], 3);
    assert.equal(record.kind, "fuse");
    assert.equal(g.faceCount(record.fusedId), 3);
    assert.equal(g.vertexKind(record.fusedId), "nesting");
  });
});

// ---- deletion as exact structural inverse --------------------------------

describe("deletion", () => {
  test("deleting a normal placement restores the prior single-vertex site", () => {
    const g = new WeaveGraph();
    g.seedHexagon();
    const v = g.boundary.find((x) => g.vertexKind(x) === "nesting");
    const before = { polys: g.polygons.size, verts: g.vertices.size, boundaryLen: g.boundary.length };
    const record = g.placePolygon(v, 6);
    assert.ok(g.deleteAt(record.u));
    assert.deepEqual({ polys: g.polygons.size, verts: g.vertices.size, boundaryLen: g.boundary.length }, before);
  });

  for (const [n, kind] of [
    [5, "normal"],
    [4, "joinEdge"],
    [3, "fuse"],
  ]) {
    test(`deleting a ${kind} placement on a 2-vertex site restores the prior boundary`, () => {
      const g = new WeaveGraph();
      const { hexVerts } = g.seedHexagon();
      g.placePolygon(hexVerts[0], 6);
      const before = { polys: g.polygons.size, verts: g.vertices.size, boundaryLen: g.boundary.length };

      const site = findNestingSite(g, 2);
      const record = g.placePolygon(site.siteVerts[0], n);
      assert.equal(record.kind, kind);
      const clickVertex = record.kind === "fuse" ? record.fusedId : record.u;
      assert.ok(g.deleteAt(clickVertex));

      assert.deepEqual({ polys: g.polygons.size, verts: g.vertices.size, boundaryLen: g.boundary.length }, before);
    });
  }

  test("delete is refused once something has been built on top (not a leaf)", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    const record = g.placePolygon(hexVerts[0], 6);
    // build on one of the fresh mid-vertices
    const childTarget = record.midVerts[0];
    g.placePolygon(childTarget, 4);
    assert.equal(g.deleteAt(record.u), false);
  });

  test("the seed hexagon itself can never be deleted", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    assert.equal(g.deleteAt(hexVerts[0]), false);
  });
});

// ---- seeding fresh polygon vertices (seeding.js geometry) -----------------

describe("seeding fresh polygon vertices", () => {
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const regular = (n) =>
    Array.from({ length: n }, (_, i) => {
      const r = 1 / (2 * Math.sin(Math.PI / n));
      return { x: r * Math.cos((2 * Math.PI * i) / n), y: r * Math.sin((2 * Math.PI * i) / n), z: 0 };
    });

  test("a chain that is part of a regular polygon is completed exactly", () => {
    for (const n of [4, 5, 6, 7, 8]) {
      const poly = regular(n);
      for (let m = 3; m < n; m++) {
        const { mid } = seedPlacementPositions(poly.slice(0, m), n - m, 0);
        mid.forEach((p, i) => assert.ok(dist(p, poly[m + i]) < 1e-9, `n=${n} m=${m} vertex ${i}`));
      }
    }
  });

  test("fresh edges are one unit long however the chain is bent", () => {
    // a hexagon's worth of chain (120 degree corner), tilted out of the
    // plane and unevenly spaced, asked to carry polygons of other sizes
    const chain = [
      { x: 1.1, y: 0, z: 0.3 },
      { x: 0, y: 0, z: 0 },
      { x: -0.45, y: 0.8, z: -0.2 },
    ];
    for (const n of [4, 5, 6, 7, 8]) {
      const { mid } = seedPlacementPositions(chain, n - 3, 0);
      for (let i = 0; i + 1 < mid.length; i++) {
        assert.ok(Math.abs(dist(mid[i], mid[i + 1]) - 1) < 1e-9, `n=${n} fresh edge ${i}`);
      }
      // the two edges joining the fresh vertices to the chain can't be
      // exact, but stay near a unit (chord-ratio seeding gave 0.6 to 3.4 on curved meshes)
      const joinA = dist(chain[2], mid[0]);
      const joinB = dist(mid[mid.length - 1], chain[0]);
      assert.ok(joinA > 0.7 && joinA < 1.3 && joinB > 0.7 && joinB < 1.3, `n=${n} joining edges ${joinA}, ${joinB}`);
    }
  });

  test("a placement through the graph gets unit edges between its fresh vertices", () => {
    const { g, p, hexVerts } = seedHex();
    const record = place(g, p, hexVerts[0], 7);
    const fresh = record.midVerts.map((id) => p.positions.get(id));
    assert.ok(fresh.length >= 2);
    for (let i = 0; i + 1 < fresh.length; i++) {
      const d = dist(fresh[i], fresh[i + 1]);
      assert.ok(Math.abs(d - 1) < 1e-9, `fresh edge ${i}: ${d}`);
    }
  });

  test("a collinear chain still yields finite positions", () => {
    const chain = [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
    ];
    const { mid } = seedPlacementPositions(chain, 2, 0);
    assert.equal(mid.length, 2);
    for (const q of mid) assert.ok(Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.z));
  });
});

describe("boundary with no apex vertices", () => {
  test("nesting sites and placement return null instead of hanging", () => {
    const g = new WeaveGraph();
    const { apexVerts } = g.seedHexagon();
    // Give every apex a second face so the whole boundary is nesting vertices.
    for (const a of apexVerts) {
      g._addTriangleFace([a, g._addVertex(), g._addVertex()]);
    }
    assert.ok(g.boundary.every((v) => g.vertexKind(v) === "nesting"));

    assert.deepEqual(g.concaveVertices(), []);
    for (const v of g.boundary) {
      assert.equal(g.nestingSiteAt(v), null);
      assert.equal(g.placePolygon(v, 6), null);
    }
  });
});

describe("serialization", () => {
  // A few placements of every kind, through JSON text and back.
  function grownGraph() {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    const first = g.placePolygon(hexVerts[0], 6);
    assert.ok(g.placePolygon(first.midVerts[0], 5));
    assert.equal(g.placePolygon(findNestingSite(g, 2).siteVerts[0], 3).kind, "fuse");
    return g;
  }
  const roundTrip = (g) => {
    const h = new WeaveGraph();
    h.loadJSON(JSON.parse(JSON.stringify(g.toJSON())));
    return h;
  };

  test("a round trip reproduces the graph exactly", () => {
    const g = grownGraph();
    const h = roundTrip(g);
    assert.deepEqual(h.toJSON(), g.toJSON());
    assert.deepEqual(h.concaveVertices(), g.concaveVertices());
    for (const v of g.vertices.keys()) assert.equal(h.faceCount(v), g.faceCount(v));
  });

  test("placement provenance survives: leaf deletion and the non-leaf guard", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    const first = g.placePolygon(hexVerts[0], 6);
    const second = g.placePolygon(first.midVerts[0], 4);
    const h = roundTrip(g);
    assert.equal(h.deleteAt(first.u), false); // has a child
    assert.ok(h.deleteAt(second.kind === "fuse" ? second.fusedId : second.u));
    assert.ok(h.deleteAt(first.u)); // a leaf again once its child is gone
  });

  test("placements after loading never reuse an existing id", () => {
    const h = roundTrip(grownGraph());
    const before = new Set([...h.vertices.keys(), ...h.polygons.keys(), ...h.triangles.keys()]);
    const record = h.placePolygon(h.concaveVertices()[0], 6);
    assert.ok(record);
    for (const id of [...record.midVerts, ...record.apexVerts, record.polygonId, ...record.triangleIds]) {
      assert.ok(!before.has(id));
    }
  });
});

// ---- starting polygon ---------------------------------------------------

describe("starting polygon", () => {
  test("any n-gon seeds one cell with a triangle on every edge", () => {
    for (const n of [3, 4, 5, 6, 7, 8]) {
      const g = new WeaveGraph();
      const { polyVerts, apexVerts } = g.seedPolygon(n);
      assert.equal(polyVerts.length, n);
      assert.equal(apexVerts.length, n);
      assert.deepEqual([...g.polygons.values()].map((p) => p.verts.length), [n]);
      assert.equal(g.triangles.size, n);
      assert.equal(g.boundary.length, 2 * n);
      assert.equal(g.apexCount(), n);
      g.boundary.forEach((v, i) => assert.equal(g.vertexKind(v), i % 2 === 0 ? "apex" : "nesting"));
      assert.deepEqual(g.placementTargets(), polyVerts);
      for (const v of polyVerts) assert.equal(g.nestingSiteAt(v).siteVerts.length, 1);
    }
  });

  test("fewer than three sides is refused", () => {
    const g = new WeaveGraph();
    assert.throws(() => g.seedPolygon(2));
  });
});

// ---- closing a mesh -----------------------------------------------------

// Seed an n-gon, then place polygons one by one: each step is [sides, k],
// placed on the first nesting site with k vertices (k = 0: any target).
function build(seedN, steps) {
  const g = new WeaveGraph();
  g.seedPolygon(seedN);
  const records = steps.map(([n, k]) => {
    const v = g.placementTargets().find((t) => !k || g.nestingSiteAt(t).siteVerts.length === k);
    return g.placePolygon(v, n);
  });
  return { g, records };
}

// Every edge borders one weave triangle and one polygon; every vertex has
// two of each.
function assertClosedAndWellFormed(g) {
  assert.equal(g.boundary.length, 0);
  for (const v of g.vertices.keys()) assert.equal(g.faceCount(v), 4, `vertex ${v}`);
  const sides = new Map();
  const add = (verts, kind) => {
    verts.forEach((a, i) => {
      const b = verts[(i + 1) % verts.length];
      const key = a < b ? a + "_" + b : b + "_" + a;
      sides.set(key, (sides.get(key) || "") + kind);
    });
  };
  for (const p of g.polygons.values()) add(p.verts, "p");
  for (const t of g.triangles.values()) add(t.verts, "t");
  for (const [key, kinds] of sides) assert.ok(kinds === "pt" || kinds === "tp", `edge ${key}: ${kinds}`);
}

const PRISM = [
  [4, 1],
  [4, 2],
  [4, 3],
  [3, 0],
];

describe("closing a mesh", () => {
  test("a triangle, three squares and a triangle close into a prism", () => {
    const { g, records } = build(3, PRISM);
    assert.deepEqual(
      records.map((r) => r.kind),
      ["normal", "joinEdge", "fuse", "close"],
    );
    assertClosedAndWellFormed(g);
    assert.equal(g.vertices.size, 9);
    assert.equal(g.triangles.size, 6);
    assert.deepEqual([...g.polygons.values()].map((p) => p.verts.length).sort(), [3, 3, 4, 4, 4]);
    assert.deepEqual(g.placementTargets(), []);
  });

  test("the same prism closes with a square when the second triangle goes in first", () => {
    const { g, records } = build(3, [
      [4, 1],
      [4, 2],
      [3, 2],
      [4, 0],
    ]);
    assert.equal(records[3].kind, "close");
    assertClosedAndWellFormed(g);
    assert.deepEqual([...g.polygons.values()].map((p) => p.verts.length).sort(), [3, 3, 4, 4, 4]);
  });

  test("tetrahedron, cube and dodecahedron close", () => {
    for (const [seedN, count, verts] of [
      [3, 4, 6],
      [4, 6, 12],
      [5, 12, 30],
    ]) {
      const g = new WeaveGraph();
      g.seedPolygon(seedN);
      for (let i = 1; i < count; i++) {
        const placed = g.placementTargets().some((v) => g.placePolygon(v, seedN));
        assert.ok(placed, `${seedN}-gon number ${i + 1}`);
      }
      assertClosedAndWellFormed(g);
      assert.equal(g.polygons.size, count);
      assert.equal(g.vertices.size, verts);
    }
  });

  test("the last face only takes its own size, at any boundary vertex", () => {
    const { g } = build(3, PRISM.slice(0, 3));
    assert.equal(g.apexCount(), 0);
    assert.equal(g.closingSize(), 3);
    assert.deepEqual(g.concaveVertices(), []);
    assert.deepEqual(g.placementTargets(), g.boundary);
    for (const v of g.boundary) {
      for (const n of [4, 5, 6]) assert.equal(g.placePolygon(v, n), null);
    }
    const before = JSON.stringify(g.toJSON());
    const record = g.placePolygon(g.boundary[1], 3);
    assert.equal(record.kind, "close");
    assert.deepEqual(g.polygons.get(record.polygonId).verts, JSON.parse(before).boundary);
  });

  test("deleting the closing cell reopens the mesh exactly", () => {
    const { g } = build(3, PRISM.slice(0, 3));
    const open = JSON.stringify(g.toJSON());
    const record = g.placePolygon(g.boundary[0], 3);
    const closing = g.polygons.get(record.polygonId);
    assert.deepEqual(g.deletionTargets(), closing.verts);
    // a vertex of the closed mesh that the closing cell doesn't touch
    const elsewhere = [...g.vertices.keys()].find((v) => !closing.verts.includes(v));
    assert.equal(g.deleteAt(elsewhere), false);
    assert.equal(g.deleteAt(closing.verts[0]), true);
    assert.equal(JSON.stringify(g.toJSON()), open);
  });

  test("a closed mesh survives a JSON round trip", () => {
    const { g } = build(3, PRISM);
    const data = JSON.parse(JSON.stringify(g.toJSON()));
    const h = new WeaveGraph();
    h.loadJSON(data);
    assertClosedAndWellFormed(h);
    assert.deepEqual(h.toJSON(), g.toJSON());
    assert.equal(h.deleteAt(h.deletionTargets()[0]), true);
    assert.equal(h.closingSize(), 3);
  });

  test("with one apex left nothing can be placed and nothing breaks", () => {
    // triangle seed, a triangle (3 apexes -> 2), then a square (2 -> 1)
    const { g, records } = build(3, [
      [3, 1],
      [4, 2],
    ]);
    assert.deepEqual(
      records.map((r) => r.kind),
      ["joinEdge", "joinEdge"],
    );
    assert.equal(g.apexCount(), 1);
    assert.equal(g.closingSize(), 0);
    assert.deepEqual(g.placementTargets(), []);
    const before = JSON.stringify(g.toJSON());
    for (const v of g.boundary) {
      assert.equal(g.nestingSiteAt(v), null);
      for (let n = 3; n <= 8; n++) assert.equal(g.placePolygon(v, n), null);
    }
    assert.equal(JSON.stringify(g.toJSON()), before);
  });

  test("a fuse that would leave a two-vertex hole is refused", () => {
    // triangle seed, a triangle, then a pentagon: two apexes with a single
    // vertex between them on one side and five on the other
    const g = new WeaveGraph();
    g.seedPolygon(3);
    g.placePolygon(g.placementTargets()[0], 3);
    g.placePolygon(g.placementTargets()[0], 5);
    assert.equal(g.apexCount(), 2);
    const sites = g.placementTargets().map((v) => g.nestingSiteAt(v));
    const single = sites.find((s) => s.siteVerts.length === 1);
    const far = sites.find((s) => s.siteVerts.length !== 1);
    assert.ok(single && far);
    const k = far.siteVerts.length;
    assert.equal(g.boundary.length, k + 3);
    const before = JSON.stringify(g.toJSON());
    // fusing across the far site would trap `single` between two triangles
    assert.equal(g.placePolygon(far.siteVerts[0], k + 1), null);
    assert.equal(JSON.stringify(g.toJSON()), before);
    // the other placements still work
    assert.equal(g.placePolygon(far.siteVerts[0], k + 2).kind, "joinEdge");
  });
});

// ---- cell sizes -----------------------------------------------------------

describe("cell sizes", () => {
  test("cells start at size 1 and an unresized graph serializes as before", () => {
    const { g } = seedHex();
    for (const p of g.polygons.values()) assert.equal(g.polygonSize(p.id), 1);
    assert.equal(g.edgeSizes().size, 0);
    for (const p of g.toJSON().polygons) assert.deepEqual(Object.keys(p), ["id", "verts"]);
  });

  test("a resized cell sizes exactly its own edges", () => {
    const { g, p, hexVerts } = seedHex();
    const record = place(g, p, hexVerts[0], 5);
    assert.equal(g.setPolygonSize(record.polygonId, 1.3), true);
    assert.equal(g.polygonSize(record.polygonId), 1.3);
    const pent = g.polygons.get(record.polygonId).verts;
    const sizes = g.edgeSizes();
    assert.equal(sizes.size, 5);
    pent.forEach((a, i) => {
      const b = pent[(i + 1) % 5];
      assert.equal(sizes.get(a < b ? a + "_" + b : b + "_" + a), 1.3);
    });
  });

  test("sizes that are not positive numbers are refused", () => {
    const { g } = seedHex();
    const id = [...g.polygons.keys()][0];
    for (const bad of [0, -1, NaN, Infinity]) assert.equal(g.setPolygonSize(id, bad), false);
    assert.equal(g.setPolygonSize(12345, 1.2), false);
    assert.equal(g.polygonSize(id), 1);
  });

  test("sizes survive a JSON round trip", () => {
    const { g, p, hexVerts } = seedHex();
    const record = place(g, p, hexVerts[0], 6);
    g.setPolygonSize(record.polygonId, 0.8);
    const h = new WeaveGraph();
    h.loadJSON(JSON.parse(JSON.stringify(g.toJSON())));
    assert.equal(h.polygonSize(record.polygonId), 0.8);
    assert.deepEqual(h.toJSON(), g.toJSON());
    assert.deepEqual([...h.edgeSizes()], [...g.edgeSizes()]);
  });
});
