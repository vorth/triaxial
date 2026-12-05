// weaveGraph.js
// Pure combinatorial + topological model of a weave graph:
// polygons and triangles glued vertex-to-vertex, one triangle per polygon edge,
// interior vertices degree-4 (2 triangles + 2 polygons alternating), boundary is
// a cycle alternating convex triangle-apex vertices (1 face) and "nesting sites"
// (the valid placement targets) - runs of one or more consecutive boundary
// vertices, each with 2 or 3 faces already, that still need more faces to
// close to the interior degree-4 profile.
//
// Representation:
//  - vertices: Map<id, { id }>                       (geometry lives elsewhere, keyed by id)
//  - polygons: Map<id, { id, verts: [id...], record }> (N >= 3, the user-placed cells)
//  - triangles: Map<id, { id, verts: [id,id,id] }>    (auto-managed filler faces)
//  - boundaries: the open boundary loops, each an array of vertex ids in
//    cyclic order. A mesh grown by placing cells has one; joining strip
//    ends (joinApexes) can split a loop in two or merge two into one, and a
//    closed mesh has none. `boundary` is the first loop, for the common case.
//
// Placement provenance: each placed polygon keeps a PlacementRecord describing
// exactly the boundary edit it made, so deletion can be its exact structural
// inverse. Deleting a polygon is only permitted while it is still a "leaf" —
// none of the fresh vertices/merges it created have since had another
// polygon placed on them. We track this with a simple child-count on each
// record; placing on a fresh vertex (or a fused vertex) increments the
// parent's childCount, and deletion is only allowed when childCount === 0.
// That is deleteAt. The app deletes with removePolygon instead, which takes
// any cell out, whatever was built on it, needs no records and drops them
// all (see "removing a cell").
//
// Each boundary vertex's "kind" is derived on demand from how many faces
// currently reference it:
//   1 face        -> apex (pure separator between nesting sites, never a
//                     click target itself)
//   2 or 3 faces  -> nesting vertex (part of some nesting site, a click target)
// (0 or 4 faces cannot occur on the boundary: 0 would mean not yet part of
// any face, which never happens for a vertex we've created; 4 means fully
// closed, i.e. interior, which removes it from the boundary loop.)

let nextId = 1;
function freshId() {
  return nextId++;
}

const edgeKey = (a, b) => (a < b ? a + "_" + b : b + "_" + a);

export class WeaveGraph {
  constructor() {
    this.vertices = new Map(); // id -> {id}
    this.polygons = new Map(); // id -> {id, verts:[...], record}
    this.triangles = new Map(); // id -> {id, verts:[a,b,c]}
    this.boundaries = []; // boundary loops: arrays of vertex ids, each in cyclic order

    this._faceCountAt = new Map(); // vertex id -> number of faces touching it
    this._facesAt = new Map(); // vertex id -> Set of face keys ("p"+id / "t"+id)

    // provenance: vertex id -> the PlacementRecord that created it (undefined for seed verts)
    this._createdBy = new Map();
  }

  // The first boundary loop ([] on a closed mesh): the whole boundary of any
  // mesh that has not had strip ends joined.
  get boundary() {
    return this.boundaries.length ? this.boundaries[0] : [];
  }

  isClosed() {
    return this.boundaries.length === 0;
  }

  reset() {
    this.vertices.clear();
    this.polygons.clear();
    this.triangles.clear();
    this.boundaries = [];
    this._faceCountAt.clear();
    this._facesAt.clear();
    this._createdBy.clear();
  }

  // ---- serialization --------------------------------------------------------

  // Plain-JSON snapshot of the whole graph, including placement provenance.
  // Records are written once each, keyed by their polygon id; record
  // references (a record's parents, a vertex's creator) become polygon ids.
  // Map and Set orders are kept, so a round trip reproduces the graph exactly.
  toJSON() {
    // `size` is written only when a cell has been resized, so documents
    // without resized cells are unchanged
    const polygons = [...this.polygons.values()].map((p) => (p.size === 1 ? { id: p.id, verts: p.verts.slice() } : { id: p.id, verts: p.verts.slice(), size: p.size }));
    const records = [];
    for (const p of this.polygons.values()) {
      if (!p.record) continue;
      const { parents, ...rest } = p.record;
      records.push({
        ...rest,
        siteVerts: rest.siteVerts.slice(),
        midVerts: rest.midVerts.slice(),
        apexVerts: rest.apexVerts.slice(),
        triangleIds: rest.triangleIds.slice(),
        parents: [...parents].map((r) => r.polygonId),
      });
    }
    // `boundary` is the first loop, as documents have always had it;
    // `boundaries` is added only when there is more than one
    const loops = this.boundaries.length > 1 ? { boundaries: this.boundaries.map((loop) => loop.slice()) } : {};
    return {
      vertices: [...this.vertices.keys()],
      polygons,
      triangles: [...this.triangles.values()].map((t) => ({ id: t.id, verts: t.verts.slice() })),
      boundary: this.boundary.slice(),
      ...loops,
      facesAt: [...this._facesAt].map(([v, keys]) => [v, [...keys]]),
      records,
      createdBy: [...this._createdBy].map(([v, r]) => [v, r.polygonId]),
    };
  }

  // Replace this graph's contents with a toJSON() snapshot.
  loadJSON(data) {
    this.reset();
    const records = new Map(data.records.map((r) => [r.polygonId, { ...r, parents: new Set() }]));
    for (const d of data.records) {
      for (const pid of d.parents) records.get(d.polygonId).parents.add(records.get(pid));
    }
    let maxId = 0;
    for (const v of data.vertices) {
      this.vertices.set(v, { id: v });
      maxId = Math.max(maxId, v);
    }
    for (const p of data.polygons) {
      this.polygons.set(p.id, { id: p.id, verts: p.verts.slice(), record: records.get(p.id) || null, size: p.size > 0 ? p.size : 1 });
      maxId = Math.max(maxId, p.id);
    }
    for (const t of data.triangles) {
      this.triangles.set(t.id, { id: t.id, verts: t.verts.slice() });
      maxId = Math.max(maxId, t.id);
    }
    if (data.boundaries) this.boundaries = data.boundaries.map((loop) => loop.slice());
    else this.boundaries = data.boundary.length ? [data.boundary.slice()] : [];
    for (const [v, keys] of data.facesAt) {
      this._facesAt.set(v, new Set(keys));
      this._faceCountAt.set(v, keys.length);
    }
    for (const [v, pid] of data.createdBy) this._createdBy.set(v, records.get(pid));
    // ids are never reused: later placements must not collide with loaded ones
    if (nextId <= maxId) nextId = maxId + 1;
  }

  // ---- internal bookkeeping -------------------------------------------------

  _addVertex(createdBy) {
    const id = freshId();
    this.vertices.set(id, { id });
    this._faceCountAt.set(id, 0);
    this._facesAt.set(id, new Set());
    if (createdBy) this._createdBy.set(id, createdBy);
    return id;
  }

  _touchFace(vertId, faceKey) {
    const set = this._facesAt.get(vertId);
    if (!set.has(faceKey)) {
      set.add(faceKey);
      this._faceCountAt.set(vertId, set.size);
    }
  }

  _untouchFace(vertId, faceKey) {
    const set = this._facesAt.get(vertId);
    if (set && set.has(faceKey)) {
      set.delete(faceKey);
      this._faceCountAt.set(vertId, set.size);
    }
  }

  _addPolygonFace(verts, record) {
    const id = freshId();
    const key = "p" + id;
    this.polygons.set(id, { id, verts: verts.slice(), record, size: 1 });
    for (const v of verts) this._touchFace(v, key);
    return id;
  }

  // ---- cell sizes -------------------------------------------------------------

  // A cell's size is the length of its sides, in units of the standard edge
  // length (1 = as placed). Every edge borders exactly one polygon (and one
  // weave triangle), so the sizes of the cells fix the length of every strip
  // span between two crossings; an edge that has no polygon yet (it leads to
  // an apex) has length 1. The graph only records sizes: the strip state
  // gives each span that much material (stripState.js).
  setPolygonSize(polygonId, size) {
    const poly = this.polygons.get(polygonId);
    if (!poly || !(size > 0) || !Number.isFinite(size)) return false;
    poly.size = size;
    return true;
  }

  polygonSize(polygonId) {
    const poly = this.polygons.get(polygonId);
    return poly ? poly.size : 1;
  }

  // Map "a_b" (a < b) -> size, for the edges of every resized cell.
  edgeSizes() {
    const sizes = new Map();
    for (const poly of this.polygons.values()) {
      if (poly.size === 1) continue;
      const n = poly.verts.length;
      for (let i = 0; i < n; i++) {
        const a = poly.verts[i];
        const b = poly.verts[(i + 1) % n];
        sizes.set(a < b ? a + "_" + b : b + "_" + a, poly.size);
      }
    }
    return sizes;
  }

  _addTriangleFace(verts) {
    const id = freshId();
    const key = "t" + id;
    this.triangles.set(id, { id, verts: verts.slice() });
    for (const v of verts) this._touchFace(v, key);
    return id;
  }

  _removePolygonFace(id) {
    const poly = this.polygons.get(id);
    if (!poly) return;
    const key = "p" + id;
    for (const v of poly.verts) this._untouchFace(v, key);
    this.polygons.delete(id);
  }

  _removeTriangleFace(id) {
    const tri = this.triangles.get(id);
    if (!tri) return;
    const key = "t" + id;
    for (const v of tri.verts) this._untouchFace(v, key);
    this.triangles.delete(id);
  }

  // Replace every occurrence of `oldId` with `newId` across all faces (used
  // when fusing two apex vertices into one). Both vertices must currently
  // exist; oldId is left in `vertices` (caller deletes it) but its face
  // bookkeeping is merged into newId's.
  _mergeVertexInto(oldId, newId) {
    const oldFaces = this._facesAt.get(oldId);
    if (!oldFaces) return;
    for (const key of oldFaces) {
      const isPoly = key[0] === "p";
      const id = parseInt(key.slice(1), 10);
      const face = isPoly ? this.polygons.get(id) : this.triangles.get(id);
      if (!face) continue;
      face.verts = face.verts.map((v) => (v === oldId ? newId : v));
      this._touchFace(newId, key);
    }
  }

  faceCount(vertId) {
    return this._faceCountAt.get(vertId) || 0;
  }

  // Where a vertex sits on the boundary: [{ loop, pos }, ...]. Empty for an
  // interior vertex, one entry for an ordinary boundary vertex, two for a
  // joined pair of strip ends that is still open on both sides (see
  // joinApexes), which can be two places in one loop.
  _occurrences(vertId) {
    const found = [];
    this.boundaries.forEach((loop, i) => {
      for (let pos = loop.indexOf(vertId); pos !== -1; pos = loop.indexOf(vertId, pos + 1)) found.push({ loop: i, pos });
    });
    return found;
  }

  onBoundary(vertId) {
    return this.boundaries.some((loop) => loop.includes(vertId));
  }

  // index of the (first) loop holding a vertex, or -1
  _loopIndexOf(vertId) {
    return this.boundaries.findIndex((loop) => loop.includes(vertId));
  }

  // vertex kind: 'apex' | 'nesting' | 'interior'
  vertexKind(vertId) {
    if (!this.onBoundary(vertId)) return "interior";
    const fc = this.faceCount(vertId);
    if (fc <= 1) return "apex";
    return "nesting"; // 2 or 3 faces
  }

  // Backwards-compatible alias used by the UI: any nesting vertex is a valid
  // click target ("concave" in the old single-vertex-only vocabulary).
  vertexType(vertId) {
    const kind = this.vertexKind(vertId);
    if (kind === "nesting") return "concave";
    if (kind === "apex") return "convex";
    return "interior";
  }

  // Apexes on one boundary loop, or on all of them.
  apexCount(loopIndex) {
    const loops = loopIndex === undefined ? this.boundaries : [this.boundaries[loopIndex]];
    let count = 0;
    for (const loop of loops) for (const v of loop) if (this.faceCount(v) <= 1) count++;
    return count;
  }

  // Every apex, i.e. every place where two strips end (the vertices
  // joinApexes can join).
  apexVertices() {
    const out = [];
    for (const loop of this.boundaries) for (const v of loop) if (this.faceCount(v) <= 1) out.push(v);
    return out;
  }

  // Nesting vertices that belong to a nesting site, i.e. one flanked by two
  // different apexes. A loop with fewer than two apexes has no such site:
  // see closingSize() for no apex, and placePolygon for one.
  concaveVertices() {
    const out = [];
    const seen = new Set();
    this.boundaries.forEach((loop, i) => {
      if (this.apexCount(i) < 2) return;
      for (const v of loop) {
        if (this.faceCount(v) < 2 || seen.has(v)) continue;
        seen.add(v);
        out.push(v);
      }
    });
    return out;
  }

  // A loop with no apex is a ring of k nesting vertices around one missing
  // face, and the only placement there is that k-gon. Returns k for the
  // loop holding `v` (without `v`: for the first such loop), or 0 when
  // there is nothing to close this way.
  closingSize(v) {
    if (v === undefined) {
      for (let i = 0; i < this.boundaries.length; i++) {
        const k = this._closingSizeOf(i);
        if (k) return k;
      }
      return 0;
    }
    for (const { loop } of this._occurrences(v)) {
      const k = this._closingSizeOf(loop);
      if (k) return k;
    }
    return 0;
  }

  // A ring that passes a vertex twice can't be closed: its face would touch
  // that vertex twice.
  _closingSizeOf(loopIndex) {
    const loop = this.boundaries[loopIndex];
    const k = loop.length;
    if (k < 3 || new Set(loop).size !== k) return 0;
    return this.apexCount(loopIndex) === 0 ? k : 0;
  }

  // Every vertex where placePolygon can currently do something. A vertex
  // that is on the boundary twice is left out (placePolygon could not tell
  // which side is meant); its neighbours on either side stand in for it.
  placementTargets() {
    const out = [];
    const seen = new Set();
    this.boundaries.forEach((loop, i) => {
      const closable = this._closingSizeOf(i) > 0;
      const hasSites = this.apexCount(i) >= 2;
      if (!closable && !hasSites) return;
      for (const v of loop) {
        if (seen.has(v) || this.faceCount(v) < 2 || this._occurrences(v).length !== 1) continue;
        seen.add(v);
        out.push(v);
      }
    });
    return out;
  }

  // Vertices whose cell deleteAt can try to remove: boundary vertices of
  // placed cells, and the vertices of cells that closed a ring (the last
  // face of a mesh, or a cell enclosed by joining strip ends).
  deletionTargets() {
    const out = [];
    const seen = new Set();
    const add = (v) => {
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    };
    for (const loop of this.boundaries) {
      for (const v of loop) {
        const poly = this.polygonAt(v);
        if (poly && poly.record) add(v);
      }
    }
    for (const p of this.polygons.values()) {
      if (p.record && p.record.kind === "close") p.verts.forEach(add);
    }
    return out;
  }

  polygonAt(vertId) {
    const set = this._facesAt.get(vertId);
    if (!set) return null;
    for (const key of set) {
      if (key[0] === "p") return this.polygons.get(parseInt(key.slice(1), 10));
    }
    return null;
  }

  // Find the maximal run of consecutive nesting-vertices in the boundary
  // loop containing `v` (a "nesting site"), plus its two flanking apexes.
  // Returns { apexLeft, siteVerts: [s1..sk], apexRight, loopIndex } or null
  // if `v` isn't a nesting vertex on exactly one place of the boundary, or
  // if its loop has fewer than two apexes (none: there are no flanks; one:
  // both flanks would be that same apex, which is not a site a polygon can
  // be nested in).
  nestingSiteAt(v) {
    const places = this._occurrences(v);
    if (places.length !== 1 || this.faceCount(v) < 2) return null;
    const loopIndex = places[0].loop;
    if (this.apexCount(loopIndex) < 2) return null;
    const loop = this.boundaries[loopIndex];
    const len = loop.length;
    const idx = places[0].pos;
    const nesting = (k) => this.faceCount(loop[k]) >= 2;

    let lo = idx;
    while (nesting((lo - 1 + len) % len)) lo = (lo - 1 + len) % len;
    let hi = idx;
    while (nesting((hi + 1) % len)) hi = (hi + 1) % len;

    const siteVerts = [];
    for (let k = lo; ; k = (k + 1) % len) {
      siteVerts.push(loop[k]);
      if (k === hi) break;
    }
    const apexLeft = loop[(lo - 1 + len) % len];
    const apexRight = loop[(hi + 1) % len];
    return { apexLeft, siteVerts, apexRight, loopIndex };
  }

  // All unique edges across polygons+triangles, for rendering & physics.
  edges() {
    const seen = new Set();
    const result = [];
    const addLoop = (verts) => {
      const n = verts.length;
      for (let i = 0; i < n; i++) {
        const a = verts[i];
        const b = verts[(i + 1) % n];
        const key = a < b ? a + "_" + b : b + "_" + a;
        if (!seen.has(key)) {
          seen.add(key);
          result.push([a, b]);
        }
      }
    };
    for (const poly of this.polygons.values()) addLoop(poly.verts);
    for (const tri of this.triangles.values()) addLoop(tri.verts);
    return result;
  }

  // All faces (for angle-regularization physics term).
  allFaces() {
    const faces = [];
    for (const poly of this.polygons.values()) faces.push(poly.verts);
    for (const tri of this.triangles.values()) faces.push(tri.verts);
    return faces;
  }

  // Each edge that currently has two adjacent faces, together with those
  // faces - this is every edge in the graph EXCEPT the open 1-D edges of
  // boundary triangles (their two "free" legs, which have no face on the
  // outside yet and so can't have a dihedral angle at all). In particular
  // this includes every edge shared between a boundary triangle and the
  // polygon cell it's attached to - "boundary" in the app's sense (a
  // triangle at the mesh's open edge) is not the same as "has only one
  // face": a boundary triangle still has two of its three edges fully
  // double-sided, and both of those are included here.
  // Returns: [{ a, b, faceA: [verts...], faceB: [verts...] }, ...]
  edgesWithAdjacentFaces() {
    const byEdge = new Map(); // key -> { a, b, faces: [verts,...] }
    const addLoop = (verts) => {
      const n = verts.length;
      for (let i = 0; i < n; i++) {
        const a = verts[i];
        const b = verts[(i + 1) % n];
        const key = a < b ? a + "_" + b : b + "_" + a;
        let entry = byEdge.get(key);
        if (!entry) {
          entry = { a, b, faces: [] };
          byEdge.set(key, entry);
        }
        entry.faces.push(verts);
      }
    };
    for (const poly of this.polygons.values()) addLoop(poly.verts);
    for (const tri of this.triangles.values()) addLoop(tri.verts);

    const result = [];
    for (const entry of byEdge.values()) {
      if (entry.faces.length === 2) {
        result.push({ a: entry.a, b: entry.b, faceA: entry.faces[0], faceB: entry.faces[1] });
      }
    }
    return result;
  }

  // For every degree-4 vertex (4 distinct edges - true for every vertex in
  // this graph except fresh triangle apexes, which only ever have 2), its 4
  // neighbors in true cyclic ANGULAR order around it. A fully-interior
  // vertex (4 faces) has this order fully backed by faces on every side; a
  // boundary "nesting" vertex (2 or 3 faces) is degree-4 too - it always
  // has all 4 of its edges already, just with one angular sector still an
  // open gap (no face there yet) rather than four - and the 4 neighbors
  // still have a well-defined cyclic order, it's just an open chain instead
  // of a closed one at the gap.
  //
  // Used by the physics collinearity term: at such a vertex, each pair of
  // OPPOSITE neighbors (2 apart in this cyclic order, i.e.
  // neighbors[0]&neighbors[2] and neighbors[1]&neighbors[3]) should end up
  // collinear through the vertex for the mesh to be locally flat there -
  // including at the boundary, where "this vertex isn't a kink" is just as
  // meaningful even though one of its four angular sectors is still open.
  // Returns: [{ v, neighbors: [n0,n1,n2,n3], firstSectorIsPolygon }, ...]
  degree4VertexNeighbors() {
    const result = [];
    for (const [v, faceKeys] of this._facesAt) {
      const faceCount = faceKeys.size;
      if (faceCount < 2 || faceCount > 4) continue; // 1 face = pure apex (degree 2), not degree-4

      // Collect, per face touching v, the pair of v's neighbors within that
      // face's own loop (the two edges of that face incident to v) - each
      // pair means those two edges are angularly CONSECUTIVE around v, with
      // this face between them.
      const faceNeighborPairs = []; // [[na,nb], ...] one per face
      for (const key of faceKeys) {
        const isPoly = key[0] === "p";
        const id = parseInt(key.slice(1), 10);
        const face = isPoly ? this.polygons.get(id) : this.triangles.get(id);
        if (!face) continue;
        const verts = face.verts;
        const n = verts.length;
        const iv = verts.indexOf(v);
        if (iv === -1) continue;
        const na = verts[(iv - 1 + n) % n];
        const nb = verts[(iv + 1) % n];
        faceNeighborPairs.push([na, nb, isPoly]);
      }
      if (faceNeighborPairs.length !== faceCount) continue;

      // A joined pair of strip ends that is still open on both sides has
      // just its two triangles, with a gap on either side, so the faces
      // alone don't chain. Each place it has on the boundary supplies a
      // gap: its two neighbours there are consecutive around it, with the
      // future polygon between them.
      if (faceCount === 2) {
        for (const { loop, pos } of this._occurrences(v)) {
          const ring = this.boundaries[loop];
          faceNeighborPairs.push([ring[(pos - 1 + ring.length) % ring.length], ring[(pos + 1) % ring.length], true]);
        }
      }

      // Chain the pairs together via shared endpoints (a half-edge walk).
      // With 4 faces this closes into a 4-cycle; with 2 or 3 faces it forms
      // an open path whose two endpoints are exactly the vertices flanking
      // the still-open gap. Either way, walking outward from an arbitrary
      // starting pair visits all of v's neighbors in true cyclic order.
      const neighbors = [faceNeighborPairs[0][0], faceNeighborPairs[0][1]];
      const used = new Set([0]);
      // extend forward from the current tail - capped at 4 total neighbors
      // (not just "one fewer step than there are pairs"), since a CLOSED
      // 4-face cycle would otherwise wrap back around and re-append its own
      // starting vertex as a spurious 5th entry, which then failed the
      // length-4 sanity check below and silently dropped every fully
      // interior vertex from the result.
      for (let step = 0; step < faceNeighborPairs.length - 1 && neighbors.length < 4; step++) {
        const current = neighbors[neighbors.length - 1];
        let found = false;
        for (let i = 0; i < faceNeighborPairs.length; i++) {
          if (used.has(i)) continue;
          const [na, nb] = faceNeighborPairs[i];
          if (na === current) {
            neighbors.push(nb);
            used.add(i);
            found = true;
            break;
          }
          if (nb === current) {
            neighbors.push(na);
            used.add(i);
            found = true;
            break;
          }
        }
        if (!found) break;
      }
      // extend backward from the current head (only needed for open chains,
      // where the initial pair might not be at either true end)
      for (let step = 0; step < faceNeighborPairs.length - 1 && neighbors.length < 4; step++) {
        const current = neighbors[0];
        let found = false;
        for (let i = 0; i < faceNeighborPairs.length; i++) {
          if (used.has(i)) continue;
          const [na, nb] = faceNeighborPairs[i];
          if (na === current) {
            neighbors.unshift(nb);
            used.add(i);
            found = true;
            break;
          }
          if (nb === current) {
            neighbors.unshift(na);
            used.add(i);
            found = true;
            break;
          }
        }
        if (!found) break;
      }
      if (neighbors.length === 4 && new Set(neighbors).size === 4) {
        // The sector between neighbors[0] and neighbors[1] is always backed
        // by a face (an open chain's gap is between neighbors[3] and
        // neighbors[0]); report whether it is a polygon or a weave triangle,
        // looked up by face class, never by vertex count (a 3-gon polygon
        // is still a polygon). Strips use this for the over/under rule.
        const first = faceNeighborPairs.find(
          ([na, nb]) => (na === neighbors[0] && nb === neighbors[1]) || (na === neighbors[1] && nb === neighbors[0]),
        );
        result.push({ v, neighbors, firstSectorIsPolygon: first ? first[2] : null });
      }
    }
    return result;
  }

  // ---- seed -------------------------------------------------------------

  // A single n-gon cell (n >= 3) with a triangle on each of its edges; all
  // n polygon vertices are boundary (nesting) targets.
  seedPolygon(n = 6) {
    if (!Number.isInteger(n) || n < 3) throw new Error(`cannot seed a ${n}-gon`);
    this.reset();
    return this.addPiece(n);
  }

  // The same cell again, as a loose piece beside whatever is already there:
  // a second weave with its own boundary, to be grown like the first and
  // attached to it by joining strip ends (joinApexes merges two boundaries
  // into one). Like the first cell, it has no record and cannot be deleted.
  addPiece(n = 6) {
    if (!Number.isInteger(n) || n < 3) throw new Error(`cannot seed a ${n}-gon`);
    const polyVerts = [];
    for (let i = 0; i < n; i++) polyVerts.push(this._addVertex());
    this._addPolygonFace(polyVerts, null);

    const apexVerts = [];
    for (let i = 0; i < n; i++) apexVerts.push(this._addVertex());

    for (let i = 0; i < n; i++) {
      const v0 = polyVerts[i];
      const v1 = polyVerts[(i + 1) % n];
      const a = apexVerts[i];
      this._addTriangleFace([v0, v1, a]);
    }

    // Boundary loop alternates apex, polyVert, apex, polyVert...
    // apex_i is flanked by polyVert_i and polyVert_{i+1}
    const loop = [];
    for (let i = 0; i < n; i++) {
      loop.push(apexVerts[(i + n - 1) % n]); // apex_{i-1}
      loop.push(polyVerts[i]);
    }
    this.boundaries.push(loop);

    return { polyVerts, apexVerts };
  }

  // Which piece each vertex belongs to: vertex id -> a number, the same for
  // all vertices joined to each other by edges. A design is one piece until
  // addPiece adds another; joining an end of one to an end of another makes
  // them one again.
  pieces() {
    const next = new Map();
    for (const v of this.vertices.keys()) next.set(v, []);
    for (const [a, b] of this.edges()) {
      next.get(a).push(b);
      next.get(b).push(a);
    }
    const piece = new Map();
    let count = 0;
    for (const start of this.vertices.keys()) {
      if (piece.has(start)) continue;
      piece.set(start, count);
      const queue = [start];
      while (queue.length) {
        for (const x of next.get(queue.pop())) {
          if (piece.has(x)) continue;
          piece.set(x, count);
          queue.push(x);
        }
      }
      count++;
    }
    return piece;
  }

  seedHexagon() {
    const { polyVerts, apexVerts } = this.seedPolygon(6);
    return { hexVerts: polyVerts, apexVerts };
  }

  // ---- placement ----------------------------------------------------------

  // Place an N-gon (N>=3) at the nesting site containing boundary vertex
  // `v` (any vertex within a multi-vertex nesting site has the same effect).
  // The new polygon always uses the site's flanking apexes plus all of its
  // existing nesting vertices as its first (k+2) vertices, where k is the
  // site's length; the remaining n-(k+2) vertices are freshly created
  // (seeding.js gives them positions), EXCEPT for two special cases:
  //   n == k+2  : no fresh vertices - the two flanking apexes become
  //               directly adjacent via one new edge (generalizes the old
  //               "triangle cell = insert an edge between the two apexes").
  //   n == k+1  : one too many existing vertices - fuse the two flanking
  //               apexes into a single vertex, which becomes adjacent to
  //               both ends of the existing chain.
  //   n < k+1   : impossible to build (too many existing vertices for the
  //               requested polygon) - returns null.
  // A boundary loop with fewer than two apexes has no nesting site:
  //   no apex   : the loop rings one missing face; the only placement is
  //               that face, a polygon with as many sides as the loop has
  //               vertices (any of its vertices as `v`). The loop is gone
  //               afterwards; with the last loop the mesh is closed.
  //   one apex  : nothing can be placed. That apex's strip ends can only
  //               meet each other, so the loop can never be closed from
  //               here (it would need a face that touches the apex twice);
  //               it is still a sound open weave.
  // Returns the PlacementRecord, or null if invalid.
  placePolygon(v, n) {
    if (n < 3) return null;
    const places = this._occurrences(v);
    if (places.length !== 1) return null; // interior, or on the boundary twice
    const loopIndex = places[0].loop;
    const closing = this._closingSizeOf(loopIndex);
    if (closing) return n === closing ? this._placeClosing(loopIndex) : null;
    const site = this.nestingSiteAt(v);
    if (!site) return null;
    const { siteVerts } = site;
    const k = siteVerts.length;
    // a site that passes a vertex twice would give a polygon that does too
    if (new Set(siteVerts).size !== k) return null;

    if (n < k + 1) return null; // too many existing vertices - fail

    if (n === k + 1) {
      // Fusing the last two apexes leaves a ring of len-k-1 vertices to
      // close. Fewer than 3 is not a face: with a single vertex on the far
      // side the two apex triangles both contain it, and fusing them would
      // make them share an edge.
      if (this.apexCount(loopIndex) === 2 && this.boundaries[loopIndex].length - k - 1 < 3) return null;
      return this._placeFusing(site, n);
    }
    if (n === k + 2) return this._placeJoiningEdge(site, n);
    return this._placeNormal(site, n);
  }

  // Normal case: n > k+2, generate (n-k-2) fresh mid-vertices continuing
  // the chain apexLeft, s1..sk, apexRight, then fan triangles around the
  // remaining open edges (apexRight -> mid_1 -> ... -> mid_last -> apexLeft).
  _placeNormal(site, n) {
    const { apexLeft: u, siteVerts, apexRight: w } = site;
    const k = siteVerts.length;
    const midCount = n - k - 2;

    const record = {
      kind: "normal",
      polygonId: null,
      u,
      siteVerts,
      w,
      midVerts: [],
      apexVerts: [],
      triangleIds: [],
      childCount: 0,
      parents: this._parentsOf([u, ...siteVerts, w]),
    };

    const midVerts = [];
    for (let i = 0; i < midCount; i++) midVerts.push(this._addVertex(record));
    record.midVerts = midVerts;

    const polyLoop = [u, ...siteVerts, w, ...midVerts];
    const polygonId = this._addPolygonFace(polyLoop, record);
    record.polygonId = polygonId;

    // Fresh triangles fill the chain w -> mid_1 -> ... -> mid_last -> u
    // (every edge of the new polygon except the k+1 reused ones along
    // apexLeft..apexRight, which already have their triangle from before).
    const chain = [w, ...midVerts, u];
    const newBoundarySegment = [];
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i];
      const b = chain[i + 1];
      const apex = this._addVertex(record);
      record.apexVerts.push(apex);
      const triId = this._addTriangleFace([a, b, apex]);
      record.triangleIds.push(triId);
      newBoundarySegment.push(a, apex);
    }
    newBoundarySegment.push(chain[chain.length - 1]); // final vertex u

    this._spliceBoundary(u, w, newBoundarySegment.slice().reverse());
    this._bumpChildCounts(record);
    return record;
  }

  // n == k+2: exact fit, no fresh vertices - close the polygon directly
  // through [apexLeft, s1..sk, apexRight] and add exactly one new triangle
  // bridging the new (apexRight -> apexLeft) edge with a fresh apex. This
  // generalizes the original triangle-cell behavior (k=1, n=3).
  _placeJoiningEdge(site) {
    const { apexLeft: u, siteVerts, apexRight: w } = site;

    const record = {
      kind: "joinEdge",
      polygonId: null,
      u,
      siteVerts,
      w,
      midVerts: [],
      apexVerts: [],
      triangleIds: [],
      childCount: 0,
      parents: this._parentsOf([u, ...siteVerts, w]),
    };

    const polyLoop = [u, ...siteVerts, w];
    const polygonId = this._addPolygonFace(polyLoop, record);
    record.polygonId = polygonId;

    const apex = this._addVertex(record);
    record.apexVerts.push(apex);
    const triId = this._addTriangleFace([w, u, apex]);
    record.triangleIds.push(triId);

    // Boundary segment replacing [u, s1..sk, w] is just [u, apex, w].
    this._spliceBoundary(u, w, [u, apex, w]);
    this._bumpChildCounts(record);
    return record;
  }

  // n == k+1: one too many existing vertices for a plain closure - fuse
  // apexLeft and apexRight into a single vertex, which becomes adjacent to
  // both s1 and sk. The fused vertex ends up with 3 faces (apexLeft's old
  // triangle, apexRight's old triangle, and the new polygon), i.e. it
  // becomes a new single-vertex nesting site itself.
  _placeFusing(site) {
    const { apexLeft: u, siteVerts, apexRight: w } = site;

    const record = {
      kind: "fuse",
      polygonId: null,
      u,
      siteVerts,
      w,
      fusedId: null,
      removedId: null, // the apex identity that was merged away (w)
      midVerts: [],
      apexVerts: [],
      triangleIds: [],
      childCount: 0,
      parents: this._parentsOf([u, ...siteVerts, w]),
    };

    // Splice the boundary FIRST (while both u and w are still distinct,
    // findable ids), replacing [u, s1..sk, w] with just [u] - w no longer
    // exists as a separate boundary entry once fused.
    this._spliceBoundary(u, w, [u]);

    // Now merge w's faces onto u and delete w's identity.
    this._mergeVertexInto(w, u);
    this.vertices.delete(w);
    this._faceCountAt.delete(w);
    this._facesAt.delete(w);
    this._createdBy.delete(w);
    record.fusedId = u;
    record.removedId = w;

    const polyLoop = [u, ...siteVerts];
    const polygonId = this._addPolygonFace(polyLoop, record);
    record.polygonId = polygonId;

    this._bumpChildCounts(record);
    return record;
  }

  // No apex left on a loop: the polygon is the loop itself, in boundary
  // order. No vertex, edge or triangle is new, so the strips are untouched;
  // the mesh just gains a face and loses that loop.
  _placeClosing(loopIndex) {
    const ring = this.boundaries[loopIndex].slice();
    const record = {
      kind: "close",
      polygonId: null,
      u: null,
      siteVerts: ring,
      w: null,
      midVerts: [],
      apexVerts: [],
      triangleIds: [],
      childCount: 0,
      parents: this._parentsOf(ring),
    };
    record.polygonId = this._addPolygonFace(ring, record);
    this.boundaries.splice(loopIndex, 1);
    this._bumpChildCounts(record);
    return record;
  }

  // ---- joining strip ends -----------------------------------------------------

  // The vertices before and after an apex on its boundary loop: the other
  // two corners of its triangle. Null if `v` is not an apex.
  apexNeighbors(v) {
    if (this.faceCount(v) > 1) return null;
    const li = this._loopIndexOf(v);
    if (li === -1) return null;
    const loop = this.boundaries[li];
    const i = loop.indexOf(v);
    return { prev: loop[(i - 1 + loop.length) % loop.length], next: loop[(i + 1) % loop.length] };
  }

  // Pairs of strip ends that cross: [i, j] (indices into `pairs`) where
  // both pairs lie on one boundary loop and each has exactly one end between
  // the ends of the other. Joined, such pairs do not seam the boundary shut
  // but run a handle through the weave, and a sheet has to pass through
  // itself to get there; almost always they are a seam's pairs matched up
  // the wrong way round.
  crossedPairs(pairs) {
    const place = pairs.map(([u, w]) => {
      const a = this._occurrences(u);
      const b = this._occurrences(w);
      if (a.length !== 1 || b.length !== 1 || a[0].loop !== b[0].loop) return null;
      return { loop: a[0].loop, lo: Math.min(a[0].pos, b[0].pos), hi: Math.max(a[0].pos, b[0].pos) };
    });
    const crossed = [];
    for (let i = 0; i < place.length; i++) {
      for (let j = i + 1; j < place.length; j++) {
        const [p, q] = [place[i], place[j]];
        if (!p || !q || p.loop !== q.loop) continue;
        const inside = (x) => x > p.lo && x < p.hi;
        if (inside(q.lo) !== inside(q.hi)) crossed.push([i, j]);
      }
    }
    return crossed;
  }

  // Join pairs of apexes, [[u1, w1], [u2, w2], ...], all at once. An apex is
  // where two strips end; joining two of them makes one crossing, through
  // which each strip that ended at one carries on as a strip that ended at
  // the other. (A fuse placement is the special case of two neighbouring
  // apexes with a polygon that exactly fits between them.)
  //
  // Around the joined vertex the two triangles sit opposite each other with
  // a gap on either side. With the boundary running a, u, b and c, w, d,
  // the cyclic order is a, b, c, d: one gap between b and c, the other
  // between d and a. This is the join that keeps a two-sided surface
  // two-sided; the other one, with a half twist, is not offered yet.
  //   - two apexes on the same loop split it in two, one loop per gap;
  //   - two apexes on different loops merge those loops into one, which
  //     then passes the joined vertex twice.
  // A joined vertex stays on the boundary for every gap that is still open.
  // Afterwards every loop left with no apex, 3 to 8 vertices and no vertex
  // twice is a cell enclosed by the joins, and is closed with its polygon
  // (the cells along a seam between consecutive pairs); larger rings stay
  // open for the user to close or not.
  //
  // Nothing is changed unless the whole batch is valid. Returns
  // { welds: [{ kept, removed }], polygonIds } or { error }. With `checkOnly`
  // nothing is changed at all: the result says whether the batch is valid.
  joinApexes(pairs, checkOnly = false) {
    const loops = this.boundaries.map((loop) => loop.slice());
    const used = new Set();
    const welds = [];
    for (const [u, w] of pairs) {
      if (u === w || used.has(u) || used.has(w)) return { error: "Each strip end can be joined only once." };
      used.add(u);
      used.add(w);
      const iu = loops.findIndex((loop) => loop.includes(u));
      const iw = loops.findIndex((loop) => loop.includes(w));
      if (iu === -1 || iw === -1 || this.faceCount(u) > 1 || this.faceCount(w) > 1) return { error: "Only strip ends on the boundary can be joined." };
      // each loop rotated to start at its apex: [u, ...X] and [w, ...Y]
      const rotated = (loop, v) => {
        const i = loop.indexOf(v);
        return [...loop.slice(i), ...loop.slice(0, i)];
      };
      let x;
      let y;
      if (iu === iw) {
        const loop = rotated(loops[iu], u);
        const j = loop.indexOf(w);
        x = loop.slice(1, j);
        y = loop.slice(j + 1);
      } else {
        x = rotated(loops[iu], u).slice(1);
        y = rotated(loops[iw], w).slice(1);
      }
      // the four neighbours around the joined vertex: a, b = before and
      // after u; c, d = before and after w
      const around = iu === iw ? [y[y.length - 1], x[0], x[x.length - 1], y[0]] : [x[x.length - 1], x[0], y[y.length - 1], y[0]];
      if (around.includes(undefined) || new Set(around).size !== 4) {
        return { error: "Those two strip ends are too close to join: their triangles share a corner." };
      }
      if (iu === iw) {
        loops.splice(iu, 1, [u, ...x], [u, ...y]);
      } else {
        loops[iu] = [u, ...x, u, ...y];
        loops.splice(iw, 1);
      }
      welds.push({ kept: u, removed: w });
      // later pairs name apexes, which are never renamed (w was one, and
      // is used up)
    }
    for (const loop of loops) {
      if (loop.length < 3) return { error: "Those joins would enclose a cell with fewer than three sides." };
    }

    if (checkOnly) return { welds, polygonIds: [] };

    // valid: apply
    for (const { kept, removed } of welds) {
      for (const record of this._parentsOf([kept, removed])) record.childCount++; // their creators can no longer be deleted
      this._mergeVertexInto(removed, kept);
      this.vertices.delete(removed);
      this._faceCountAt.delete(removed);
      this._facesAt.delete(removed);
      this._createdBy.delete(removed);
    }
    this.boundaries = loops;

    const joined = new Set(welds.map((weld) => weld.kept));
    const polygonIds = [];
    for (let i = this.boundaries.length - 1; i >= 0; i--) {
      const k = this._closingSizeOf(i);
      if (k && k <= WeaveGraph.MAX_AUTO_CLOSE && this.boundaries[i].some((v) => joined.has(v))) {
        polygonIds.push(this._placeClosing(i).polygonId);
      }
    }
    return { welds, polygonIds };
  }

  // Splice the boundary loop, replacing the contiguous block from vertex
  // `u` to vertex `w` (inclusive on both ends) with `replacement`. Callers
  // that need to fuse u and w into one id must call this BEFORE performing
  // the fusion, while both are still distinct, findable boundary entries.
  // `u` and `w` are apexes, so each is on the boundary exactly once.
  _spliceBoundary(u, w, replacement) {
    const li = this._loopIndexOf(u);
    if (li === -1) return;
    const loop = this.boundaries[li];
    const len = loop.length;
    const idxU = loop.indexOf(u);
    const idxW = loop.indexOf(w);
    if (idxW === -1) return;
    const rest = [];
    for (let k = 1; k <= len - 1; k++) {
      const pos = (idxW + k) % len;
      if (pos === idxU) break;
      rest.push(loop[pos]);
    }
    this.boundaries[li] = [...replacement, ...rest];
  }

  _parentsOf(vertIds) {
    const parents = new Set();
    for (const id of vertIds) {
      const p = this._createdBy.get(id);
      if (p) parents.add(p);
    }
    return parents;
  }

  _bumpChildCounts(record) {
    for (const p of record.parents) p.childCount++;
  }

  // ---- removing a cell ---------------------------------------------------------

  // Remove a cell, whatever has been built on it since. Faces only ever go;
  // none is changed:
  //  - the polygon goes;
  //  - a weave triangle goes with it if the cell was the only polygon it
  //    touched (the triangles standing on the cell's free sides). A triangle
  //    that still borders another cell stays, and its side that faced this
  //    cell is boundary now;
  //  - a vertex left with no face goes.
  // In terms of the strips: the spans that only this cell needed are taken
  // out, and no strip is cut anywhere else. The boundary loops are then
  // traced afresh (_retraceBoundaries).
  //
  // Any cell can go, in the middle of a mesh too (that leaves a hole, with a
  // loop of its own), and a piece may fall in two. Only the last cell of the
  // whole design cannot be removed.
  //
  // A corner of the cell can be left with nothing but two triangles, tip to
  // tip: the same thing joinApexes makes of two strip ends, a vertex on the
  // boundary twice, where two strips still cross and a cell can be placed
  // on either side. That happens where the cell was placed by fusing two
  // ends, where it sat on a join, and where the cells since built on its
  // two neighbouring ends are all that is left around the corner. The two
  // tips stay one vertex. (Splitting them into two free ends was tried: it
  // leaves four strip ends lying exactly on top of each other, and strips
  // that collide jam there.)
  //
  // For a cell nothing was built on this gives the same mesh as deleteAt,
  // the exact inverse of its placement, except that deleteAt takes the two
  // ends of a fuse apart again. The placement records are dropped for every
  // cell, though: they describe a history the mesh no longer has, so
  // deleteAt has nothing to go on afterwards.
  //
  // Returns null if nothing was removed, otherwise { polygonId, verts,
  // triangleIds, vertexIds }: the cell's vertices, and the triangles and
  // vertices removed with it.
  removePolygon(polygonId) {
    const poly = this.polygons.get(polygonId);
    if (!poly || this.polygons.size <= 1) return null;
    const verts = poly.verts.slice();
    const n = verts.length;
    // the triangle standing on each side of the cell
    const sides = verts.map((a, i) => this._triangleOnEdge(a, verts[(i + 1) % n]));
    // which way a loop made only of the cell's own sides is to run
    const withCell = this._holeRunsWithCell(polygonId);
    const before = this.boundaries;
    this._removePolygonFace(polygonId);

    const polygonEdges = this._polygonEdgeKeys();
    const triangleIds = [];
    const touched = new Set(verts);
    for (const tri of new Set(sides)) {
      if (!tri) continue;
      const held = tri.verts.some((a, i) => polygonEdges.has(edgeKey(a, tri.verts[(i + 1) % 3])));
      if (held) continue;
      for (const v of tri.verts) touched.add(v);
      this._removeTriangleFace(tri.id);
      triangleIds.push(tri.id);
    }
    const vertexIds = [];
    for (const v of touched) {
      if (this.faceCount(v) > 0) continue;
      this.vertices.delete(v);
      this._faceCountAt.delete(v);
      this._facesAt.delete(v);
      vertexIds.push(v);
    }

    for (const p of this.polygons.values()) p.record = null;
    this._createdBy.clear();
    this.boundaries = this._retraceBoundaries(before, (loop) => {
      const at = verts.indexOf(loop[0]);
      const runsWithCell = verts[(at + 1) % n] === loop[1 % loop.length];
      return runsWithCell !== withCell;
    });
    return { polygonId, verts, triangleIds, vertexIds };
  }

  // "a_b" for every side of every polygon.
  _polygonEdgeKeys() {
    const keys = new Set();
    for (const p of this.polygons.values()) {
      p.verts.forEach((a, i) => keys.add(edgeKey(a, p.verts[(i + 1) % p.verts.length])));
    }
    return keys;
  }

  // The triangle that has both a and b (the one standing on that side of a
  // polygon), or null.
  _triangleOnEdge(a, b) {
    for (const key of this._facesAt.get(a) || []) {
      if (key[0] !== "t") continue;
      const tri = this.triangles.get(parseInt(key.slice(1), 10));
      if (tri && tri.verts.includes(b)) return tri;
    }
    return null;
  }

  // The boundary loops after faces have been removed, from the faces that
  // are left and the loops there were before.
  //
  // A boundary edge is a side of a weave triangle that no polygon shares.
  // At an ordinary boundary vertex two of them meet and the loop runs from
  // one to the other. Where two triangles meet tip to tip (joined strip
  // ends open on both sides, or what removePolygon can leave of a cell's
  // corner) there are four, and the boundary passes twice, each time from
  // one triangle to the other. A pass that `previous` has is kept;
  // removing a cell opens at most one more at such a vertex, and that one
  // is the two edges left over.
  //
  // Direction. Loops have one: nestingSiteAt's left and right, and the ring
  // order joinApexes welds in, go by it, and the loops of one piece have to
  // agree with each other (they all run the same way round the surface, as
  // seen from one side of it) or a join between two of them comes out
  // twisted. Nothing in the faces records that side: neither triangles nor
  // polygons keep their vertices in a dependable order. So a new loop takes
  // its direction from the old one wherever it still has an edge of it;
  // a loop made only of new edges (the hole left by a cell from the middle
  // of a mesh) is given `fresh`, a function from the undirected loop to
  // whether to turn it round.
  //
  // Loops come in the order of the old loops they share an edge with, each
  // starting where it first meets that old loop; new ones follow.
  _retraceBoundaries(previous, fresh = () => false) {
    const polygonEdges = this._polygonEdgeKeys();
    const ends = new Map(); // vertex -> [edge]
    const edges = [];
    for (const tri of this.triangles.values()) {
      for (let i = 0; i < 3; i++) {
        const a = tri.verts[i];
        const b = tri.verts[(i + 1) % 3];
        if (polygonEdges.has(edgeKey(a, b))) continue;
        const edge = { a, b, used: false };
        for (const v of [a, b]) {
          if (!ends.has(v)) ends.set(v, []);
          ends.get(v).push(edge);
        }
        edges.push(edge);
      }
    }
    const rank = new Map(); // "a>b" -> where that edge was in the old loops
    const through = new Map(); // "a>b" -> the vertex after b in its old loop
    let count = 0;
    for (const loop of previous) {
      loop.forEach((a, i) => {
        const b = loop[(i + 1) % loop.length];
        const c = loop[(i + 2) % loop.length];
        rank.set(a + ">" + b, count++);
        through.set(a + ">" + b, c);
        through.set(c + ">" + b, a);
      });
    }
    const other = (edge, v) => (edge.a === v ? edge.b : edge.a);
    const passes = new Map(); // vertex with four edges -> Map edge -> the edge it runs on to
    const passAt = (at) => {
      if (passes.has(at)) return passes.get(at);
      const here = ends.get(at);
      const pass = new Map();
      for (const e of here) {
        const f = here.find((x) => x !== e && !pass.has(x) && through.get(other(e, at) + ">" + at) === other(x, at));
        if (f && !pass.has(e)) {
          pass.set(e, f);
          pass.set(f, e);
        }
      }
      const rest = here.filter((e) => !pass.has(e));
      if (rest.length === 2) {
        pass.set(rest[0], rest[1]);
        pass.set(rest[1], rest[0]);
      }
      passes.set(at, pass);
      return pass;
    };
    const loops = [];
    for (const first of edges) {
      if (first.used) continue;
      let loop = [];
      let from = first.a;
      for (let edge = first; edge && !edge.used; ) {
        edge.used = true;
        loop.push(from);
        const at = other(edge, from);
        const here = ends.get(at);
        const next = here.length === 2 ? (here[0] === edge ? here[1] : here[0]) : passAt(at).get(edge);
        from = at;
        edge = next;
      }
      // which way round: with the old loops, where it has an edge of them
      let turn = null;
      let best = Infinity;
      let bestAt = 0;
      for (let i = 0; i < loop.length && turn === null; i++) {
        const [a, b] = [loop[i], loop[(i + 1) % loop.length]];
        if (rank.has(a + ">" + b)) turn = false;
        else if (rank.has(b + ">" + a)) turn = true;
      }
      if (turn === null) turn = fresh(loop);
      if (turn) loop = loop.reverse();
      loop.forEach((a, i) => {
        const r = rank.get(a + ">" + loop[(i + 1) % loop.length]);
        if (r !== undefined && r < best) {
          best = r;
          bestAt = i;
        }
      });
      loops.push({ loop: [...loop.slice(bestAt), ...loop.slice(0, bestAt)], best });
    }
    loops.sort((x, y) => x.best - y.best);
    return loops.map((x) => x.loop);
  }

  // Whether the loop left by taking a cell out of the middle of a mesh runs
  // the way the cell's own vertices are listed (true) or the other way
  // (false), given the loops the mesh already has. Called before the cell
  // is removed.
  //
  // The faces are walked outward from the cell, side by side, carrying
  // along whether each one lists its vertices the same way round the
  // surface as the cell does (two faces that agree run along the side they
  // share in opposite directions). The first triangle reached that has a
  // boundary edge says which way the existing loops run relative to their
  // triangles; the new loop must run that way relative to its own, which
  // are the cell's neighbours across its sides.
  //
  // A mesh with no boundary at all gives true: there is nothing to agree
  // with. On a mesh that is not orientable the answer depends on the walk,
  // and no answer is right.
  _holeRunsWithCell(polygonId) {
    const facesOnEdge = new Map(); // "a_b" -> [{ face, forward }]
    const note = (face, verts) => {
      verts.forEach((a, i) => {
        const b = verts[(i + 1) % verts.length];
        const key = edgeKey(a, b);
        if (!facesOnEdge.has(key)) facesOnEdge.set(key, []);
        facesOnEdge.get(key).push({ face, forward: a < b });
      });
    };
    for (const p of this.polygons.values()) note(p, p.verts);
    for (const t of this.triangles.values()) note(t, t.verts);
    const runs = new Map(); // "a>b" for every boundary edge as its loop runs it
    for (const loop of this.boundaries) loop.forEach((a, i) => runs.set(a + ">" + loop[(i + 1) % loop.length], true));

    const start = this.polygons.get(polygonId);
    const agrees = new Map([[start, true]]); // face -> lists its vertices the cell's way round
    const queue = [start];
    while (queue.length) {
      const face = queue.shift();
      const same = agrees.get(face);
      const n = face.verts.length;
      for (let i = 0; i < n; i++) {
        const [a, b] = [face.verts[i], face.verts[(i + 1) % n]];
        const sharing = facesOnEdge.get(edgeKey(a, b));
        if (sharing.length === 1) {
          // a boundary edge of this triangle. Listed the cell's way round,
          // the triangle runs a>b if `same`; the loop runs it one way or
          // the other.
          const loopWithTriangle = runs.has(a + ">" + b) === same;
          // The cell's neighbour across a side runs that side against the
          // cell, so a loop that runs with its triangles runs against the
          // cell's listing.
          return !loopWithTriangle;
        }
        const mine = sharing.find((x) => x.face === face);
        const theirs = sharing.find((x) => x.face !== face);
        if (agrees.has(theirs.face)) continue;
        // two faces that agree run their shared side in opposite directions
        agrees.set(theirs.face, mine.forward !== theirs.forward ? same : !same);
        queue.push(theirs.face);
      }
    }
    return true;
  }

  // ---- deletion -------------------------------------------------------------

  // Delete the polygon that "caps" the given boundary vertex, but only if
  // it is still a leaf placement (childCount === 0). Returns true if deleted.
  deleteAt(vertId) {
    // An interior vertex has two polygons; the only removable one is a cell
    // that closed a ring there.
    const poly = this.onBoundary(vertId) ? this.polygonAt(vertId) : this._closingPolygonAt(vertId);
    if (!poly || !poly.record) return false; // can't delete the seed polygon
    return this._deleteRecord(poly.record);
  }

  _closingPolygonAt(vertId) {
    for (const p of this.polygons.values()) {
      if (p.record && p.record.kind === "close" && p.verts.includes(vertId)) return p;
    }
    return null;
  }

  _deleteRecord(record) {
    if (record.childCount > 0) return false;

    if (record.kind === "close") return this._undoClose(record);
    if (record.kind === "fuse") return this._undoFuse(record);
    if (record.kind === "joinEdge") return this._undoJoinEdge(record);
    return this._undoNormal(record);
  }

  _verifyFreshUntouched(record) {
    for (const mv of record.midVerts) {
      if (!this.vertices.has(mv)) return false;
      if (this.faceCount(mv) !== 3) return false;
    }
    for (const av of record.apexVerts) {
      if (!this.vertices.has(av)) return false;
      if (this.faceCount(av) !== 1) return false;
    }
    return true;
  }

  _removeFreshVerts(record) {
    for (const mv of record.midVerts) {
      this.vertices.delete(mv);
      this._faceCountAt.delete(mv);
      this._facesAt.delete(mv);
      this._createdBy.delete(mv);
    }
    for (const av of record.apexVerts) {
      this.vertices.delete(av);
      this._faceCountAt.delete(av);
      this._facesAt.delete(av);
      this._createdBy.delete(av);
    }
  }

  _unbumpChildCounts(record) {
    for (const p of record.parents) p.childCount--;
  }

  _undoClose(record) {
    if (!this.polygons.has(record.polygonId)) return false;
    this._removePolygonFace(record.polygonId);
    this.boundaries.push(record.siteVerts.slice());
    this._unbumpChildCounts(record);
    return true;
  }

  _undoNormal(record) {
    const { u, siteVerts, w, midVerts, apexVerts } = record;
    if (!this._verifyFreshUntouched(record)) return false;

    const freshSet = new Set([...midVerts, ...apexVerts]);
    const li = this._loopIndexOf(u);
    if (li === -1) return false;
    const loop = this.boundaries[li];
    const idxU = loop.indexOf(u);
    const idxW = loop.indexOf(w);
    if (idxW === -1) return false;

    const len = loop.length;
    let k = idxU;
    let steps = 0;
    let ok = false;
    while (steps < len) {
      k = (k + 1) % len;
      steps++;
      const vv = loop[k];
      if (vv === w) {
        ok = true;
        break;
      }
      if (!freshSet.has(vv)) {
        ok = false;
        break;
      }
    }
    if (!ok) return false;

    for (const triId of record.triangleIds) this._removeTriangleFace(triId);
    this._removePolygonFace(record.polygonId);
    this._removeFreshVerts(record);

    // Restore boundary: replace the [u, ...fresh..., w] block with
    // [u, s1..sk, w].
    const p0 = loop.indexOf(w);
    const survivors = [];
    let p = p0;
    while (true) {
      survivors.push(loop[p]);
      if (p === idxU) break;
      p = (p + 1) % len;
    }
    survivors.shift(); // drop leading w
    survivors.pop(); // drop trailing u
    this.boundaries[li] = [u, ...siteVerts, w, ...survivors];

    this._unbumpChildCounts(record);
    return true;
  }

  _undoJoinEdge(record) {
    const { u, siteVerts, w, apexVerts } = record;
    if (!this._verifyFreshUntouched(record)) return false;
    const apex = apexVerts[0];

    const li = this._loopIndexOf(apex);
    if (li === -1) return false;
    const loop = this.boundaries[li];
    // boundary segment is currently [..., u, apex, w, ...]
    const idxApex = loop.indexOf(apex);
    const len = loop.length;
    const idxU = (idxApex - 1 + len) % len;
    const idxW = (idxApex + 1) % len;
    if (loop[idxU] !== u || loop[idxW] !== w) return false;

    for (const triId of record.triangleIds) this._removeTriangleFace(triId);
    this._removePolygonFace(record.polygonId);
    this._removeFreshVerts(record);

    const survivors = [];
    let p = idxW;
    while (true) {
      survivors.push(loop[p]);
      if (p === idxU) break;
      p = (p + 1) % len;
    }
    survivors.shift();
    survivors.pop();
    this.boundaries[li] = [u, ...siteVerts, w, ...survivors];

    this._unbumpChildCounts(record);
    return true;
  }

  _undoFuse(record) {
    const { u, siteVerts, w, fusedId, removedId } = record;
    // fusedId (== u) must still exist and have exactly the 3 faces this
    // placement left it with (its own old triangle, the ex-apexRight's old
    // triangle, and this polygon) - if anything else was placed on it since
    // (besides this polygon), childCount would already be > 0 and we
    // wouldn't reach here, but double check face count as a sanity guard.
    if (!this.vertices.has(fusedId)) return false;
    if (this.faceCount(fusedId) !== 3) return false;

    // Recover which two faces at fusedId are the original flanking
    // triangles (everything on fusedId except this polygon).
    const polyKey = "p" + record.polygonId;
    const otherFaceKeys = [...this._facesAt.get(fusedId)].filter((k) => k !== polyKey);
    if (otherFaceKeys.length !== 2) return false;

    this._removePolygonFace(record.polygonId);

    // Recreate `removedId` (w) and repoint one of the two flanking
    // triangles (whichever one originally belonged to apexRight) back onto
    // it. We identify apexRight's triangle as the one that does NOT
    // contain sk-adjacent... simplest robust rule: apexLeft's triangle
    // contains s1 (siteVerts[0]); apexRight's triangle contains sk (last
    // siteVert). Whichever remaining face contains the last siteVert is
    // the one to repoint onto the restored w.
    const sk = siteVerts[siteVerts.length - 1];
    let apexRightFaceKey = null;
    for (const key of otherFaceKeys) {
      const isPoly = key[0] === "p";
      const id = parseInt(key.slice(1), 10);
      const face = isPoly ? this.polygons.get(id) : this.triangles.get(id);
      if (face && face.verts.includes(sk)) {
        apexRightFaceKey = key;
        break;
      }
    }
    if (!apexRightFaceKey) return false;

    this.vertices.set(removedId, { id: removedId });
    this._faceCountAt.set(removedId, 0);
    this._facesAt.set(removedId, new Set());

    const isPoly = apexRightFaceKey[0] === "p";
    const faceId = parseInt(apexRightFaceKey.slice(1), 10);
    const face = isPoly ? this.polygons.get(faceId) : this.triangles.get(faceId);
    face.verts = face.verts.map((v) => (v === fusedId ? removedId : v));
    this._untouchFace(fusedId, apexRightFaceKey);
    this._touchFace(removedId, apexRightFaceKey);

    // Restore boundary: the single fused-vertex entry becomes [u, s1..sk, w] again.
    const li = this._loopIndexOf(fusedId);
    if (li === -1) return false;
    const loop = this.boundaries[li];
    const idx = loop.indexOf(fusedId);
    // fusedId's position is replaced in place
    this.boundaries[li] = [...loop.slice(0, idx), u, ...siteVerts, w, ...loop.slice(idx + 1)];

    this._unbumpChildCounts(record);
    return true;
  }
}

// The largest ring that joinApexes closes by itself: the largest polygon
// the app offers.
WeaveGraph.MAX_AUTO_CLOSE = 8;
