// weaveGraph.test.js
// Run with: node --test
//
// Covers the combinatorial/topological model (weaveGraph.js) and placement
// seeding (seeding.js): placement (normal, joinEdge, fuse, and the
// too-many-vertices failure), deletion as the exact structural inverse of
// each (deleteAt), and removing any cell at all (removePolygon, which is
// what the app's Delete does). Strip mechanics are covered in
// rapierWeave.test.js.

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

// ---- several boundaries, and joining strip ends ---------------------------

// Every edge borders one weave triangle and at most one polygon; the edges
// with no polygon are exactly the edges of the boundary loops; a vertex is
// on the boundary once (1 or 3 faces), twice (2 faces: joined, and still
// open on both sides) or not at all (4 faces).
function assertWellFormedWithBoundaries(g) {
  const key = (a, b) => (a < b ? a + "_" + b : b + "_" + a);
  const sides = new Map();
  const add = (verts, kind) => {
    assert.equal(new Set(verts).size, verts.length, `${kind} repeats a vertex: ${verts}`);
    verts.forEach((a, i) => {
      const k = key(a, verts[(i + 1) % verts.length]);
      sides.set(k, (sides.get(k) || "") + kind);
    });
  };
  for (const p of g.polygons.values()) add(p.verts, "p");
  for (const t of g.triangles.values()) add(t.verts, "t");
  for (const [k, kinds] of sides) assert.ok(["pt", "tp", "t"].includes(kinds), `edge ${k}: ${kinds}`);
  const times = new Map();
  let loopEdges = 0;
  for (const loop of g.boundaries) {
    loop.forEach((v, i) => {
      times.set(v, (times.get(v) || 0) + 1);
      assert.equal(sides.get(key(v, loop[(i + 1) % loop.length])), "t", `loop edge at ${v}`);
      loopEdges++;
    });
  }
  assert.equal(loopEdges, [...sides.values()].filter((kinds) => kinds === "t").length);
  for (const v of g.vertices.keys()) {
    const n = times.get(v) || 0;
    const faces = g.faceCount(v);
    assert.ok(n === 0 ? faces === 4 : n === 1 ? faces === 1 || faces === 3 : n === 2 && faces === 2, `vertex ${v}: ${faces} faces, on the boundary ${n} times`);
  }
}

const copyOf = (g) => {
  const h = new WeaveGraph();
  h.loadJSON(JSON.parse(JSON.stringify(g.toJSON())));
  return h;
};

// The strip ends either side of the first notch holding `k` nesting vertices.
function endsAcrossNotch(g, k) {
  const loop = g.boundary;
  const ends = loop.filter((v) => g.faceCount(v) === 1);
  for (let i = 0; i < ends.length; i++) {
    const [u, w] = [ends[i], ends[(i + 1) % ends.length]];
    if ((loop.indexOf(w) - loop.indexOf(u) + loop.length) % loop.length === k + 1) return [u, w];
  }
  return null;
}

describe("joining strip ends", () => {
  test("joining opposite ends of a hexagon leaves two boundaries through one vertex", () => {
    const { g, apexVerts } = seedHex();
    const vertices = g.vertices.size;
    const result = g.joinApexes([[apexVerts[0], apexVerts[3]]]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.welds, [{ kept: apexVerts[0], removed: apexVerts[3] }]);
    assert.deepEqual(result.polygonIds, []);
    const u = apexVerts[0];
    assert.equal(g.vertices.size, vertices - 1);
    assert.equal(g.vertices.has(apexVerts[3]), false);
    assert.deepEqual(g.boundaries.map((loop) => loop.length), [6, 6]);
    assert.ok(g.boundaries.every((loop) => loop.includes(u)));
    assert.equal(g.faceCount(u), 2);
    assert.equal(g.apexCount(), 4);
    assert.equal(g.apexCount(0), 2);
    assert.equal(g.apexCount(1), 2);
    assertWellFormedWithBoundaries(g);
    // the joined vertex is a crossing with four neighbours, but not a place to click
    const entry = g.degree4VertexNeighbors().find((e) => e.v === u);
    assert.equal(new Set(entry.neighbors).size, 4);
    assert.equal(g.nestingSiteAt(u), null);
    assert.ok(!g.placementTargets().includes(u));
    assert.ok(!g.apexVertices().includes(u));
  });

  test("ends whose triangles share a corner are too close to join", () => {
    const { g, apexVerts } = seedHex();
    const before = JSON.stringify(g.toJSON());
    assert.match(g.joinApexes([[apexVerts[0], apexVerts[1]]]).error, /too close/);
    assert.equal(JSON.stringify(g.toJSON()), before);
  });

  test("an end can be joined only once, and only ends can be joined", () => {
    const { g, hexVerts, apexVerts } = seedHex();
    const before = JSON.stringify(g.toJSON());
    assert.match(g.joinApexes([[apexVerts[0], apexVerts[3]], [apexVerts[0], apexVerts[2]]]).error, /only once/);
    assert.match(g.joinApexes([[apexVerts[0], apexVerts[0]]]).error, /only once/);
    assert.match(g.joinApexes([[apexVerts[0], hexVerts[3]]]).error, /strip ends/);
    assert.match(g.joinApexes([[apexVerts[0], 98765]]).error, /strip ends/);
    assert.equal(JSON.stringify(g.toJSON()), before);
  });

  test("a batch is all or nothing", () => {
    const { g, apexVerts } = seedHex();
    const before = JSON.stringify(g.toJSON());
    // the first pair alone is fine; the second is too close
    const result = g.joinApexes([[apexVerts[0], apexVerts[3]], [apexVerts[1], apexVerts[2]]]);
    assert.ok(result.error);
    assert.equal(JSON.stringify(g.toJSON()), before);
  });

  test("a check changes nothing and agrees with the real join", () => {
    const { g, apexVerts } = seedHex();
    const before = JSON.stringify(g.toJSON());
    assert.equal(g.joinApexes([[apexVerts[0], apexVerts[3]]], true).error, undefined);
    assert.ok(g.joinApexes([[apexVerts[0], apexVerts[1]]], true).error);
    assert.equal(JSON.stringify(g.toJSON()), before);
  });

  test("joining across a notch closes the cell enclosed", () => {
    const { g, p, hexVerts } = seedHex();
    place(g, p, hexVerts[0], 6);
    const pair = endsAcrossNotch(g, 2);
    assert.ok(pair, "a notch with two nesting vertices");
    const loopBefore = g.boundary.length;
    const result = g.joinApexes([pair]);
    assert.equal(result.error, undefined);
    assert.equal(result.polygonIds.length, 1);
    const cell = g.polygons.get(result.polygonIds[0]);
    assert.equal(cell.verts.length, 3);
    assert.ok(cell.verts.includes(result.welds[0].kept));
    assert.deepEqual(g.boundaries.map((loop) => loop.length), [loopBefore - 3]);
    assert.equal(g.faceCount(result.welds[0].kept), 3); // now an ordinary nesting vertex
    assertWellFormedWithBoundaries(g);
  });

  test("the cell a join closed can be deleted, leaving its ring open", () => {
    const { g, p, hexVerts } = seedHex();
    place(g, p, hexVerts[0], 6);
    const result = g.joinApexes([endsAcrossNotch(g, 2)]);
    const cell = g.polygons.get(result.polygonIds[0]);
    assert.ok(g.deletionTargets().includes(cell.verts[0]));
    assert.ok(g.deleteAt(cell.verts.find((v) => v !== result.welds[0].kept)));
    assert.equal(g.polygons.has(cell.id), false);
    assert.equal(g.boundaries.length, 2);
    assertWellFormedWithBoundaries(g);
    // and that ring closes again with a click on it
    const ring = g.boundaries.find((loop) => loop.length === 3);
    assert.equal(g.closingSize(ring[1]), 3);
    assert.equal(g.placePolygon(ring[1], 3).kind, "close");
    assert.equal(g.boundaries.length, 1);
  });

  test("cells can be placed and deleted on either boundary after a join", () => {
    const { g, apexVerts } = seedHex();
    g.joinApexes([[apexVerts[0], apexVerts[3]]]);
    for (const loop of g.boundaries.map((l) => l.slice())) {
      const v = loop.find((x) => g.placementTargets().includes(x));
      assert.ok(v !== undefined, "a place to click on each boundary");
      const before = JSON.stringify(g.toJSON());
      const record = g.placePolygon(v, 6);
      assert.ok(record);
      assertWellFormedWithBoundaries(g);
      assert.ok(g.deleteAt(record.midVerts[0] ?? record.apexVerts[0]));
      assert.deepEqual(JSON.parse(JSON.stringify(g.toJSON())).polygons, JSON.parse(before).polygons);
      assertWellFormedWithBoundaries(g);
    }
  });

  test("the polygons whose ends were joined can no longer be deleted", () => {
    const { g, p, hexVerts } = seedHex();
    const record = place(g, p, hexVerts[0], 6);
    const fresh = record.apexVerts[0];
    const far = g.apexVertices().find((v) => !g.joinApexes([[fresh, v]], true).error);
    assert.ok(far !== undefined);
    g.joinApexes([[fresh, far]]);
    const polygons = g.polygons.size;
    for (const v of record.midVerts) assert.equal(g.deleteAt(v), false);
    assert.equal(g.polygons.size, polygons);
  });

  test("several boundaries survive a JSON round trip; a single one is saved as before", () => {
    const { g, apexVerts } = seedHex();
    assert.equal("boundaries" in g.toJSON(), false);
    g.joinApexes([[apexVerts[0], apexVerts[3]]]);
    const json = JSON.parse(JSON.stringify(g.toJSON()));
    assert.equal(json.boundaries.length, 2);
    const h = copyOf(g);
    assert.deepEqual(h.boundaries, g.boundaries);
    assert.deepEqual(h.toJSON(), g.toJSON());
    assertWellFormedWithBoundaries(h);
  });

  test("pairs that cross are told apart from pairs that nest", () => {
    const { g, apexVerts } = seedHex();
    const [a0, a1, a2, a3, a4, a5] = apexVerts;
    // round the boundary: a0 a1 a2 a3 a4 a5
    assert.deepEqual(g.crossedPairs([[a0, a3], [a1, a4]]), [[0, 1]]);
    assert.deepEqual(g.crossedPairs([[a3, a0], [a4, a1]]), [[0, 1]]);
    assert.deepEqual(g.crossedPairs([[a0, a3], [a1, a2]]), []);
    assert.deepEqual(g.crossedPairs([[a0, a3], [a4, a5]]), []);
    assert.deepEqual(g.crossedPairs([[a0, a2], [a1, a4], [a3, a5]]), [[0, 1], [1, 2]]);
    assert.deepEqual(g.crossedPairs([[a0, a3]]), []);
    // ends on different boundaries never cross
    g.joinApexes([[a0, a3]]);
    assert.equal(g.boundaries.length, 2);
    assert.deepEqual(g.crossedPairs([[a1, a4], [a2, a5]]), []);
  });

  test("joining every opposite pair of a hexagon's ends closes the mesh", () => {
    const { g, apexVerts } = seedHex();
    const result = g.joinApexes([0, 1, 2].map((i) => [apexVerts[i], apexVerts[i + 3]]));
    assert.equal(result.error, undefined);
    assert.equal(g.isClosed(), true);
    assert.equal(g.apexCount(), 0);
    assert.deepEqual([...g.polygons.values()].map((poly) => poly.verts.length), [6, 6, 6]);
    assertClosedAndWellFormed(g);
  });

  test("random placements, joins and deletions keep the graph well formed", () => {
    let seed = 4242;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let joins = 0;
    for (let trial = 0; trial < 150; trial++) {
      const g = new WeaveGraph();
      g.seedPolygon(3 + Math.floor(rnd() * 6));
      for (let step = 0; step < 30 && !g.isClosed(); step++) {
        const r = rnd();
        const before = JSON.stringify(g.toJSON());
        let changed = true;
        if (r < 0.25) {
          const pool = g.apexVertices();
          const pairs = [];
          while (pool.length >= 2 && pairs.length < 1 + Math.floor(rnd() * 3)) {
            pairs.push([pool.splice(Math.floor(rnd() * pool.length), 1)[0], pool.splice(Math.floor(rnd() * pool.length), 1)[0]]);
          }
          if (!pairs.length) continue;
          const check = g.joinApexes(pairs, true);
          assert.equal(JSON.stringify(g.toJSON()), before);
          const result = g.joinApexes(pairs);
          assert.equal(!!result.error, !!check.error);
          changed = !result.error;
          if (changed) joins++;
        } else if (r < 0.35) {
          const targets = g.deletionTargets();
          if (!targets.length) continue;
          changed = g.deleteAt(targets[Math.floor(rnd() * targets.length)]);
        } else {
          const targets = g.placementTargets();
          if (!targets.length) continue;
          const v = targets[Math.floor(rnd() * targets.length)];
          const site = g.nestingSiteAt(v);
          const n = g.closingSize(v) || (rnd() < 0.6 ? site.siteVerts.length + 1 + Math.floor(rnd() * 2) : 3 + Math.floor(rnd() * 6));
          changed = !!g.placePolygon(v, n);
        }
        if (!changed) assert.equal(JSON.stringify(g.toJSON()), before, "a refused edit changed the graph");
        else {
          assertWellFormedWithBoundaries(g);
          assert.deepEqual(copyOf(g).toJSON(), g.toJSON());
        }
      }
    }
    assert.ok(joins > 100, `only ${joins} joins`);
  });
});

// ---- loose pieces -----------------------------------------------------------

describe("loose pieces", () => {
  test("a second cell is its own piece, with its own boundary", () => {
    const { g, hexVerts, apexVerts } = seedHex();
    const before = JSON.parse(JSON.stringify(g.toJSON()));
    const added = g.addPiece(5);
    assert.equal(added.polyVerts.length, 5);
    assert.equal(g.polygons.size, 2);
    assert.deepEqual(g.boundaries.map((loop) => loop.length), [12, 10]);
    assert.equal(g.apexCount(), 11);
    // nothing of the first piece has changed
    assert.deepEqual(g.boundaries[0], before.boundary);
    const piece = g.pieces();
    assert.equal(new Set(piece.values()).size, 2);
    for (const v of [...hexVerts, ...apexVerts]) assert.equal(piece.get(v), piece.get(hexVerts[0]));
    for (const v of [...added.polyVerts, ...added.apexVerts]) assert.equal(piece.get(v), piece.get(added.polyVerts[0]));
    assert.notEqual(piece.get(hexVerts[0]), piece.get(added.polyVerts[0]));
    assertWellFormedWithBoundaries(g);
    assert.deepEqual(copyOf(g).toJSON(), g.toJSON());
  });

  test("each piece is grown on its own", () => {
    const { g } = seedHex();
    const added = g.addPiece(6);
    for (const v of added.polyVerts) assert.ok(g.placementTargets().includes(v));
    const first = g.boundaries[0].slice();
    assert.ok(g.placePolygon(added.polyVerts[0], 6));
    assert.deepEqual(g.boundaries[0], first);
    assert.ok(g.boundaries[1].length > 12);
    assert.equal(g.polygons.size, 3);
    assert.equal(new Set(g.pieces().values()).size, 2);
    assertWellFormedWithBoundaries(g);
  });

  test("joining an end of one piece to an end of another makes them one", () => {
    const { g, apexVerts } = seedHex();
    const added = g.addPiece(6);
    const result = g.joinApexes([[added.apexVerts[0], apexVerts[2]]]);
    assert.equal(result.error, undefined);
    assert.equal(new Set(g.pieces().values()).size, 1);
    // the two boundaries are one now, through the joined vertex twice
    assert.deepEqual(g.boundaries.map((loop) => loop.length), [24]);
    assert.equal(g.faceCount(result.welds[0].kept), 2);
    assert.equal(g.apexCount(), 10);
    assertWellFormedWithBoundaries(g);
  });

  test("ends on different pieces never count as crossed", () => {
    const { g, apexVerts } = seedHex();
    const added = g.addPiece(6);
    assert.deepEqual(g.crossedPairs([0, 2, 4].map((i) => [added.apexVerts[i], apexVerts[i]])), []);
    assert.deepEqual(g.crossedPairs([[added.apexVerts[0], apexVerts[0]], [added.apexVerts[2], apexVerts[4]], [added.apexVerts[4], apexVerts[2]]]), []);
  });

  test("three ends of a loose hexagon joined to three of another: a cap", () => {
    const { g, apexVerts } = seedHex();
    const added = g.addPiece(6);
    const result = g.joinApexes([0, 2, 4].map((i) => [added.apexVerts[i], apexVerts[i]]));
    assert.equal(result.error, undefined);
    assert.equal(new Set(g.pieces().values()).size, 1);
    assertWellFormedWithBoundaries(g);
    assert.deepEqual(copyOf(g).toJSON(), g.toJSON());
  });

  test("starting over leaves one piece", () => {
    const { g } = seedHex();
    g.addPiece(6);
    g.seedPolygon(4);
    assert.equal(g.boundaries.length, 1);
    assert.equal(new Set(g.pieces().values()).size, 1);
  });
});

// ---- removing a cell, whatever was built on it ---------------------------------

// Faces and boundary loops as text, the loops each turned to start at their
// smallest vertex: equal for two graphs that are the same mesh.
function meshOf(g) {
  const faces = [...g.polygons.values(), ...g.triangles.values()].map((f) => f.id + ":" + f.verts.join(",")).sort();
  const loops = g.boundaries
    .map((loop) => {
      const at = loop.indexOf(Math.min(...loop));
      return [...loop.slice(at), ...loop.slice(0, at)].join(",");
    })
    .sort();
  return { vertices: [...g.vertices.keys()].sort((a, b) => a - b), faces, loops };
}

// Whether the boundary loops of every piece run the same way round it.
// Faces are walked side by side, carrying along whether each lists its
// vertices the same way round the surface as the first (two that agree
// run along the side they share in opposite directions); every boundary
// edge then runs either with its triangle or against it, and within one
// piece all of them must do the same.
function loopsAgree(g) {
  const key = (a, b) => (a < b ? a + "_" + b : b + "_" + a);
  const onEdge = new Map();
  const note = (face) => {
    face.verts.forEach((a, i) => {
      const b = face.verts[(i + 1) % face.verts.length];
      if (!onEdge.has(key(a, b))) onEdge.set(key(a, b), []);
      onEdge.get(key(a, b)).push({ face, forward: a < b });
    });
  };
  for (const p of g.polygons.values()) note(p);
  for (const t of g.triangles.values()) note(t);
  const runs = new Set();
  for (const loop of g.boundaries) loop.forEach((a, i) => runs.add(a + ">" + loop[(i + 1) % loop.length]));
  const agrees = new Map();
  for (const root of g.polygons.values()) {
    if (agrees.has(root)) continue;
    agrees.set(root, true);
    const queue = [root];
    let sense = null;
    while (queue.length) {
      const face = queue.shift();
      const same = agrees.get(face);
      const n = face.verts.length;
      for (let i = 0; i < n; i++) {
        const [a, b] = [face.verts[i], face.verts[(i + 1) % n]];
        const sharing = onEdge.get(key(a, b));
        if (sharing.length === 1) {
          const withTriangle = runs.has(a + ">" + b) === same;
          if (sense === null) sense = withTriangle;
          else if (sense !== withTriangle) return false;
          continue;
        }
        const mine = sharing.find((x) => x.face === face);
        const theirs = sharing.find((x) => x.face !== face);
        if (agrees.has(theirs.face)) continue;
        agrees.set(theirs.face, mine.forward !== theirs.forward ? same : !same);
        queue.push(theirs.face);
      }
    }
  }
  return true;
}

// A hexagon with six more round it: the first is then in the middle.
function flower() {
  const g = new WeaveGraph();
  const { hexVerts } = g.seedHexagon();
  const middle = g.polygonAt(hexVerts[0]).id;
  for (const v of hexVerts) assert.ok(g.placePolygon(v, 6), "a petal on every corner");
  return { g, hexVerts, middle };
}

describe("removing a cell", () => {
  for (const [n, kind] of [
    [6, "normal"],
    [5, "normal"],
    [4, "joinEdge"],
  ]) {
    test(`a ${kind} cell nothing was built on: the same mesh as deleting it (n=${n})`, () => {
      const g = new WeaveGraph();
      const { hexVerts } = g.seedHexagon();
      g.placePolygon(hexVerts[0], 6);
      const record = g.placePolygon(findNestingSite(g, 2).siteVerts[0], n);
      assert.equal(record.kind, kind);
      const deleted = copyOf(g);
      assert.ok(deleted.deleteAt(record.u));
      const removed = g.removePolygon(record.polygonId);
      assert.deepEqual(removed.verts, [record.u, ...record.siteVerts, record.w, ...record.midVerts]);
      assert.deepEqual([...removed.triangleIds].sort(), [...record.triangleIds].sort());
      assert.deepEqual([...removed.vertexIds].sort(), [...record.midVerts, ...record.apexVerts].sort());
      assert.deepEqual(meshOf(g), meshOf(deleted));
      assertWellFormedWithBoundaries(g);
    });
  }

  test("a cell that was built on goes; what was built on it stays, as a piece of its own", () => {
    const { g, hexVerts } = seedHex();
    const first = g.placePolygon(hexVerts[0], 6);
    // on the corner of the first furthest from everything else
    const second = g.placePolygon(first.midVerts[1], 6);
    assert.deepEqual(g.nestingSiteAt(first.midVerts[1]), null, "that corner is closed in now");
    assert.equal(g.deleteAt(first.u), false, "deleteAt will not: it has a child");
    const removed = g.removePolygon(first.polygonId);
    assert.ok(removed);
    assert.ok(!g.polygons.has(first.polygonId));
    assert.ok(g.polygons.has(second.polygonId));
    assert.equal(g.polygons.size, 2);
    assertWellFormedWithBoundaries(g);
    assert.ok(loopsAgree(g));
    // the second cell touched nothing but the first
    assert.equal(new Set(g.pieces().values()).size, 2);
    assert.equal(g.boundaries.length, 2);
    // every side of the second cell still has its triangle, each with a free end
    assert.deepEqual(g.boundaries.map((loop) => loop.length).sort(), [12, 12]);
    assert.equal(g.apexCount(), 12);
    assert.deepEqual(copyOf(g).toJSON(), g.toJSON());
    // and both pieces can be built on
    for (const v of g.polygons.get(second.polygonId).verts) assert.ok(g.placementTargets().includes(v));
    assert.ok(g.placePolygon(g.polygons.get(second.polygonId).verts[0], 6));
    assertWellFormedWithBoundaries(g);
  });

  test("the first cell can go like any other, but the last cell stays", () => {
    const { g, hexVerts } = seedHex();
    const seedId = g.polygonAt(hexVerts[0]).id;
    const placed = g.placePolygon(hexVerts[0], 5);
    assert.ok(g.removePolygon(seedId));
    assert.deepEqual([...g.polygons.keys()], [placed.polygonId]);
    assert.equal(g.boundaries.length, 1);
    assert.equal(g.boundary.length, 10);
    assertWellFormedWithBoundaries(g);
    assert.equal(g.removePolygon(placed.polygonId), null);
    assert.equal(g.removePolygon(12345), null);
    assert.equal(g.polygons.size, 1);
  });

  test("a cell from the middle leaves a hole with a loop of its own, which a cell fills again", () => {
    const { g, hexVerts, middle } = flower();
    for (const v of hexVerts) assert.equal(g.vertexKind(v), "interior");
    const outer = g.boundary.slice();
    const removed = g.removePolygon(middle);
    assert.deepEqual(removed.triangleIds, [], "every triangle round it borders two petals");
    assert.deepEqual(removed.vertexIds, []);
    assert.equal(g.boundaries.length, 2);
    assert.deepEqual(g.boundaries[0], outer, "the outer loop is as it was");
    assert.deepEqual([...g.boundaries[1]].sort(), [...hexVerts].sort());
    assertWellFormedWithBoundaries(g);
    assert.ok(loopsAgree(g), "the hole runs the same way round the surface as the outer loop");
    // no strip end on the hole: only a hexagon fits
    assert.equal(g.closingSize(hexVerts[0]), 6);
    const closed = g.placePolygon(hexVerts[2], 6);
    assert.equal(closed.kind, "close");
    assert.deepEqual(g.boundaries, [outer]);
    assertWellFormedWithBoundaries(g);
  });

  test("with a petal gone as well, its neighbours still touch tip to tip where its inner corner was", () => {
    const { g, hexVerts, middle } = flower();
    g.removePolygon(middle);
    const petals = [...g.polygons.keys()];
    assert.ok(g.removePolygon(petals[0]));
    // the triangles either side of that corner each border a neighbour:
    // both stay, the corner with them, and the ring of five is still a ring
    assert.equal(g.boundaries.length, 2, "the hole is still closed off");
    const corner = hexVerts.find((v) => g.faceCount(v) === 2);
    assert.ok(corner !== undefined, "one corner of the hole has only two triangles left");
    assert.deepEqual(g.boundaries.map((loop) => loop.filter((v) => v === corner).length), [1, 1], "it is on both loops");
    assertWellFormedWithBoundaries(g);
    assert.ok(loopsAgree(g));
    // the next petal gone too: the triangle between the two has no cell
    // left, and the hole opens to the outside
    assert.ok(g.removePolygon(petals[1]));
    assert.equal(g.boundaries.length, 1);
    assertWellFormedWithBoundaries(g);
    assert.ok(loopsAgree(g));
  });

  test("a cell that fused two strip ends leaves them one vertex, on the boundary twice", () => {
    const g = new WeaveGraph();
    const { hexVerts } = g.seedHexagon();
    g.placePolygon(hexVerts[0], 6);
    const record = g.placePolygon(findNestingSite(g, 2).siteVerts[0], 3);
    assert.equal(record.kind, "fuse");
    const vertices = g.vertices.size;
    assert.ok(g.removePolygon(record.polygonId));
    assert.equal(g.vertices.size, vertices, "no vertex comes or goes");
    assert.equal(g.faceCount(record.fusedId), 2);
    // once on the outer loop, once on the three-sided hole the cell left
    assert.deepEqual(g.boundaries.map((loop) => loop.filter((v) => v === record.fusedId).length), [1, 1]);
    assert.equal(g.boundaries[1].length, 3);
    assertWellFormedWithBoundaries(g);
    assert.ok(loopsAgree(g));
    // the same triangle fits there again
    const again = g.placePolygon(record.siteVerts[0], 3);
    assert.equal(again.kind, "close");
    assert.equal(g.faceCount(record.fusedId), 3);
    assert.equal(g.boundaries.length, 1);
    assertWellFormedWithBoundaries(g);
  });

  test("a cell enclosed by joining strip ends goes, and the join stays", () => {
    const { g, hexVerts } = seedHex();
    g.placePolygon(hexVerts[0], 6);
    const joined = g.joinApexes([endsAcrossNotch(g, 2)]);
    assert.equal(joined.polygonIds.length, 1, "the notch closed into a cell");
    const deleted = copyOf(g);
    const cell = g.polygons.get(joined.polygonIds[0]);
    assert.ok(deleted.deleteAt(cell.verts.find((v) => v !== joined.welds[0].kept)));
    const before = g.vertices.size;
    assert.ok(g.removePolygon(cell.id));
    assert.equal(g.vertices.size, before);
    assert.equal(g.faceCount(joined.welds[0].kept), 2, "still joined");
    assert.deepEqual(meshOf(g), meshOf(deleted), "as deleteAt leaves it");
    assertWellFormedWithBoundaries(g);
    assert.ok(loopsAgree(g));
  });

  test("the placement records go with it: deleteAt has nothing to go on afterwards", () => {
    const { g, hexVerts } = seedHex();
    const first = g.placePolygon(hexVerts[0], 6);
    const leaf = g.placePolygon(hexVerts[3], 6);
    g.removePolygon(first.polygonId);
    assert.equal(g.polygons.get(leaf.polygonId).record, null);
    assert.equal(g.deleteAt(leaf.u), false);
    assert.deepEqual(g.toJSON().records, []);
    assert.deepEqual(g.toJSON().createdBy, []);
    // cells placed from here on have records again, and removing works on
    assert.ok(g.placePolygon(g.placementTargets()[0], 6));
    assert.ok(g.removePolygon(leaf.polygonId));
    assertWellFormedWithBoundaries(g);
  });

  test("random building, joining and removing keeps the mesh well formed and its loops agreeing", () => {
    let seed = 20261203;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (list) => list[Math.floor(random() * list.length)];
    let removed = 0;
    let fromTheMiddle = 0;
    let builtAfter = 0;
    for (let build = 0; build < 120; build++) {
      const g = new WeaveGraph();
      g.seedPolygon(pick([4, 5, 6, 6, 6, 8]));
      let removedHere = false;
      for (let step = 0; step < 40; step++) {
        const r = random();
        let did = false;
        if (r < 0.12 && g.apexCount() >= 2) {
          const ends = g.apexVertices();
          const pair = [pick(ends), pick(ends)];
          did = pair[0] !== pair[1] && !g.joinApexes([pair], true).error && !g.joinApexes([pair]).error;
        } else if (r < 0.15) {
          g.addPiece(pick([5, 6, 8]));
          did = true;
        } else if (r < 0.4 && g.polygons.size > 1) {
          const cell = pick([...g.polygons.values()]);
          if (cell.verts.every((v) => !g.onBoundary(v))) fromTheMiddle++;
          assert.ok(g.removePolygon(cell.id));
          removed++;
          removedHere = true;
          did = true;
          assertWellFormedWithBoundaries(g);
          assert.ok(loopsAgree(g), `build ${build} step ${step}`);
          assert.deepEqual(copyOf(g).toJSON(), g.toJSON());
        } else {
          const targets = g.placementTargets();
          if (!targets.length) continue;
          const v = pick(targets);
          const site = g.nestingSiteAt(v);
          if (site && site.apexLeft === site.apexRight) continue; // the single-apex bug (CLAUDE.md)
          did = !!g.placePolygon(v, g.closingSize(v) || pick([4, 5, 6, 6, 6, 7, 8]));
          if (did && removedHere) builtAfter++;
        }
        if (!did) continue;
        // placing a triangle or a square can run into the known fuse bug
        // (two triangles sharing an edge): leave such a build there
        const edges = new Map();
        for (const t of g.triangles.values()) t.verts.forEach((a, i) => { const b = t.verts[(i + 1) % 3]; const k = a < b ? a + "_" + b : b + "_" + a; edges.set(k, (edges.get(k) || 0) + 1); });
        if ([...edges.values()].some((c) => c > 1)) break;
      }
    }
    assert.ok(removed > 500, `cells removed: ${removed}`);
    assert.ok(fromTheMiddle > 10, `of them from the middle: ${fromTheMiddle}`);
    assert.ok(builtAfter > 500, `placements after a removal: ${builtAfter}`);
  });
});
