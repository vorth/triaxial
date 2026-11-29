// seeding.js
// Initial positions for the fresh vertices a placement creates, computed
// from the positions of the nesting site's existing chain. Pure: the caller
// supplies the chain positions (from wherever positions currently live) and
// decides where the results go.
//
// Fresh polygon vertices: the unit-edge regular n-gon that best fits the
// chain (least squares over rigid motions), with the chain matched to n-gon
// vertices 0..m-1 and the fresh vertices read off the rest. Fresh edges are
// then exactly one unit and the junction edges as close as the chain allows,
// however curved or uneven the mesh already is there.
//
// (The earlier chord-ratio construction, D = A + R(n)*(C - B) slid along
// the chain's last three points, only looked at those three points and
// extrapolated: on a mesh that had left the plane it seeded spans from 0.6
// to 3.4 units long with 100-degree twists. It remains as the fallback for
// a collinear chain, where no fit exists.)
//
// `knownPts`: positions {x,y,z} of [u, ...siteVerts, w] (or [u, ...siteVerts]
// for a fuse), in polygon-loop order, exactly as WeaveGraph.placePolygon
// used them. `midCount`: fresh polygon vertices to generate after the
// chain. `apexCount`: fresh triangle apexes, one per edge of the chain
// [w, ...mids, u] (a single entry for the join-edge case, bridging w->u).
// Returns { mid: [{x,y,z}...], apex: [{x,y,z}...] }.
export function seedPlacementPositions(knownPts, midCount, apexCount) {
  const n = knownPts.length + midCount; // total sides of the new polygon
  const mid = midCount > 0 ? fitRegularPolygon(knownPts, n) || chordRatioVertices(knownPts, midCount, n) : [];
  const loopPts = knownPts.concat(mid);

  // Local surface normal at this corner (from the chain's first 3 known
  // points), used only to give triangle apexes a small alternating fold
  // jitter so a flat start isn't an exact saddle.
  const [pu, p2, p3] = knownPts;
  let nx = (pu.y - p2.y) * (p3.z - p2.z) - (pu.z - p2.z) * (p3.y - p2.y);
  let ny = (pu.z - p2.z) * (p3.x - p2.x) - (pu.x - p2.x) * (p3.z - p2.z);
  let nz = (pu.x - p2.x) * (p3.y - p2.y) - (pu.y - p2.y) * (p3.x - p2.x);
  const nlen = Math.hypot(nx, ny, nz) || 1;
  nx /= nlen;
  ny /= nlen;
  nz /= nlen;

  // centroid of the new polygon loop, used to orient each apex outward
  let cx = 0,
    cy = 0,
    cz = 0;
  for (const p of loopPts) {
    cx += p.x;
    cy += p.y;
    cz += p.z;
  }
  cx /= loopPts.length;
  cy /= loopPts.length;
  cz /= loopPts.length;

  // Apexes: one per edge along [w, mid_1, ..., mid_last, u].
  const w = loopPts[knownPts.length - 1];
  const u = loopPts[0];
  const chain = [w, ...mid, u];
  const jitter = 0.02;
  const apex = [];
  for (let i = 0; i < apexCount; i++) {
    const pa = chain[i];
    const pb = chain[i + 1];
    const mx = (pa.x + pb.x) / 2;
    const my = (pa.y + pb.y) / 2;
    const mz = (pa.z + pb.z) / 2;
    let dx = mx - cx,
      dy = my - cy,
      dz = mz - cz;
    const dlen = Math.hypot(dx, dy, dz) || 1;
    dx /= dlen;
    dy /= dlen;
    dz /= dlen;
    // equilateral-triangle apex height for the actual base edge length
    const edgeLen = Math.hypot(pb.x - pa.x, pb.y - pa.y, pb.z - pa.z) || 1;
    const height = (edgeLen * Math.sqrt(3)) / 2;
    const foldSign = i % 2 === 0 ? -1 : 1;
    apex.push({
      x: mx + dx * height + foldSign * jitter * nx,
      y: my + dy * height + foldSign * jitter * ny,
      z: mz + dz * height + foldSign * jitter * nz,
    });
  }
  return { mid, apex };
}

// Vertices m..n-1 of the unit-edge regular n-gon whose vertices 0..m-1 best
// fit `known` (m = known.length >= 3). The n-gon is planar, so the rigid
// motion is the 3x2 matrix with orthonormal columns nearest the covariance
// A = sum (p_i - pbar)(q_i - qbar)^T, i.e. its polar factor A (A^T A)^-1/2.
// Returns null when the chain is (nearly) collinear.
function fitRegularPolygon(known, n) {
  const m = known.length;
  const r = 1 / (2 * Math.sin(Math.PI / n));
  const q = [];
  for (let i = 0; i < n; i++) q.push([r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n)]);
  let px = 0;
  let py = 0;
  let pz = 0;
  let qx = 0;
  let qy = 0;
  for (let i = 0; i < m; i++) {
    px += known[i].x / m;
    py += known[i].y / m;
    pz += known[i].z / m;
    qx += q[i][0] / m;
    qy += q[i][1] / m;
  }
  // A: 3x2, columns a and b
  const a = [0, 0, 0];
  const b = [0, 0, 0];
  for (let i = 0; i < m; i++) {
    const d = [known[i].x - px, known[i].y - py, known[i].z - pz];
    const u = q[i][0] - qx;
    const v = q[i][1] - qy;
    for (let k = 0; k < 3; k++) {
      a[k] += d[k] * u;
      b[k] += d[k] * v;
    }
  }
  // S = A^T A (2x2 symmetric), S^-1/2 = (S + sqrt(det) I)^-1 * sqrt(tr + 2 sqrt(det))
  const saa = a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
  const sab = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sbb = b[0] * b[0] + b[1] * b[1] + b[2] * b[2];
  const det = saa * sbb - sab * sab;
  if (!(det > 1e-9 * saa * sbb) || det <= 0) return null;
  const sd = Math.sqrt(det);
  const scale = Math.sqrt(saa + sbb + 2 * sd) / ((saa + sd) * (sbb + sd) - sab * sab);
  const i00 = (sbb + sd) * scale;
  const i01 = -sab * scale;
  const i11 = (saa + sd) * scale;
  // M = A S^-1/2: images of the template's x and y axes
  const ex = [a[0] * i00 + b[0] * i01, a[1] * i00 + b[1] * i01, a[2] * i00 + b[2] * i01];
  const ey = [a[0] * i01 + b[0] * i11, a[1] * i01 + b[1] * i11, a[2] * i01 + b[2] * i11];
  const out = [];
  for (let i = m; i < n; i++) {
    const u = q[i][0] - qx;
    const v = q[i][1] - qy;
    out.push({ x: px + ex[0] * u + ey[0] * v, y: py + ex[1] * u + ey[1] * v, z: pz + ex[2] * u + ey[2] * v });
  }
  return out;
}

function chordRatioVertices(knownPts, midCount, n) {
  const ratio = n === 3 ? 0 : Math.sin((3 * Math.PI) / n) / Math.sin(Math.PI / n);
  const mid = [];
  let A = knownPts[knownPts.length - 3];
  let B = knownPts[knownPts.length - 2];
  let C = knownPts[knownPts.length - 1];
  for (let i = 0; i < midCount; i++) {
    const D = { x: A.x + ratio * (C.x - B.x), y: A.y + ratio * (C.y - B.y), z: A.z + ratio * (C.z - B.z) };
    mid.push(D);
    A = B;
    B = C;
    C = D;
  }
  return mid;
}
