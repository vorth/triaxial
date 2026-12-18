import * as THREE from "three";
import { TrackballControls } from "three/addons/controls/TrackballControls.js";
import { WeaveGraph } from "./weaveGraph.js";
import { DEFAULT_STRIP_PARAMS, buildStripModel, createRibbonLayout, writeRibbonMesh, crossingPosition } from "./strips.js";
import { seedPlacementPositions } from "./seeding.js";
import { reconcileStripState, punchStripState, joinTies, joinGuides, bringPieces } from "./stripState.js";
import { DEFAULT_CUT_SETTINGS, cutList, groupCutList, layoutSheets, sheetSVG, mapPDF, cuttingLengthMM, modelWidths, maxWidthMM } from "./cutSheets.js";
import { DEFAULT_RAPIER_PARAMS, initRapier, createWeave, setWeaveParams, stepWeave, disposeWeave, startPull, pullProgress, endPull } from "./rapierWeave.js";

// ---------------------------------------------------------------------------
// Scene setup
// ---------------------------------------------------------------------------

const app = document.querySelector("design-app");
await Promise.all([customElements.whenDefined("design-app"), initRapier()]);

const container = document.getElementById("viewport");

const scene = new THREE.Scene();
scene.background = null; // the page's gradient shows through (style.css #viewport)

const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
camera.position.set(0, 0, 8);

// preserveDrawingBuffer: frames are drawn only on demand, so the browser
// must be able to repaint the canvas from the last one.
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setClearColor(0x000000, 0);
// gentle highlights: filmic tone mapping keeps lit faces from washing out
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
container.appendChild(renderer.domElement);

// Light: a warm sky and a cool ground (hemisphere), a soft key light from
// the upper right (dirLight, below) and a dim cool fill from the left, so
// the ribbons read as paper with gentle shading rather than flat colour,
// with enough ambient that faces turned away stay their own colour.
scene.add(new THREE.HemisphereLight(0xfff4e6, 0x8a93a8, 1.0));
scene.add(new THREE.AmbientLight(0xffffff, 0.45)); // no face goes muddy
const fillLight = new THREE.DirectionalLight(0xc9d8ff, 0.35);
fillLight.position.set(-4, -1, 2);
scene.add(fillLight);

// ---------------------------------------------------------------------------
// On-demand rendering. Frames run only while something is changing: the
// weave is still relaxing, the camera is moving (including trackball
// momentum after release), or the view needs redrawing after an edit.
// ---------------------------------------------------------------------------

const SETTLE_FRAMES = 30; // consecutive quiet frames before physics pauses
let rafId = 0;
let settled = false;
let quietFrames = 0;
let geometryDirty = true; // ribbons/targets need rewriting from the strip state

function wake() {
  if (!rafId) rafId = requestAnimationFrame(frame);
}

// Resume physics after anything that can move the weave.
function unsettle() {
  settled = false;
  quietFrames = 0;
  wake();
}

const controls = new TrackballControls(camera, renderer.domElement);
controls.rotateSpeed = 3.0;
controls.zoomSpeed = 1.2;
controls.panSpeed = 0.8;
controls.noPan = false;
controls.staticMoving = false;
controls.dynamicDampingFactor = 0.15;
// TrackballControls only advances inside update(), and reports 'change'
// only when the camera actually moved, so its momentum keeps the loop
// awake until it decays. Input events wake the loop to start a gesture.
controls.addEventListener("change", wake);
for (const type of ["pointerdown", "wheel"]) renderer.domElement.addEventListener(type, wake);
renderer.domElement.addEventListener("pointermove", (e) => e.buttons && wake());
window.addEventListener("keydown", wake);

// With nothing being drawn, the picture is only as safe as the browser's
// copy of it: a lost WebGL context leaves the canvas blank (no ribbons, no
// targets to click) until the next frame, and browsers may also drop a
// canvas while its window is hidden. So draw a frame whenever the context
// comes back or the page is shown, focused or pointed at again.
function redraw() {
  geometryDirty = true;
  wake();
}
renderer.domElement.addEventListener("webglcontextrestored", redraw);
renderer.domElement.addEventListener("pointerenter", redraw);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && redraw());
window.addEventListener("focus", redraw);
window.addEventListener("pageshow", redraw);

// The canvas fills the viewport below <design-app>'s nav bar, not the window.
function resize() {
  const w = container.clientWidth;
  const h = container.clientHeight;
  if (w === 0 || h === 0) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  controls.handleResize();
  wake();
}
new ResizeObserver(resize).observe(container);
resize();

// ---------------------------------------------------------------------------
// Graph + strips. The weave graph is topology only; every position lives in
// the strip state, which the Rapier weave (rapierWeave.js) moves and writes
// back every frame. Graph vertices are located through its crossing table
// (crossingPosition). Graph positions exist only once, to build the seed's
// strips.
// ---------------------------------------------------------------------------

const graph = new WeaveGraph();

// Face-on regular unit-edge polygon in the XY plane with equilateral
// boundary triangles: the apex radius is the polygon's apothem plus a unit
// triangle's height.
function seedLayout(polyVerts, apexVerts) {
  const n = polyVerts.length;
  const positions = new Map();
  const polyR = 1 / (2 * Math.sin(Math.PI / n)); // circumradius for edge length 1
  for (let i = 0; i < n; i++) {
    const a = ((2 * Math.PI) / n) * i - Math.PI / 2;
    positions.set(polyVerts[i], { x: polyR * Math.cos(a), y: polyR * Math.sin(a), z: 0 });
  }
  const apexR = polyR * Math.cos(Math.PI / n) + Math.sqrt(3) / 2;
  for (let i = 0; i < n; i++) {
    const a = ((2 * Math.PI) / n) * i - Math.PI / 2 + Math.PI / n;
    positions.set(apexVerts[i], { x: apexR * Math.cos(a), y: apexR * Math.sin(a), z: 0 });
  }
  return positions;
}

const STRIP_STORAGE_KEY = "weaveGraph.stripParams";
const stripParams = { ...DEFAULT_STRIP_PARAMS };
try {
  const raw = JSON.parse(localStorage.getItem(STRIP_STORAGE_KEY) || "{}");
  for (const key of ["width", "thickness"]) {
    if (typeof raw[key] === "number" && Number.isFinite(raw[key])) stripParams[key] = raw[key];
  }
} catch {
  // ignore - defaults are fine
}

const SOLVER_STORAGE_KEY = "triaxial.rapierParams";
const solverParams = { ...DEFAULT_RAPIER_PARAMS };
try {
  const raw = JSON.parse(localStorage.getItem(SOLVER_STORAGE_KEY) || "{}");
  for (const key of Object.keys(DEFAULT_RAPIER_PARAMS)) {
    if (typeof raw[key] === "number" && Number.isFinite(raw[key])) solverParams[key] = raw[key];
  }
} catch {
  // ignore - defaults are fine
}

let stripModel = null;
let stripState = null;
let weave = null; // Rapier world built from stripModel + stripState
let ribbonLayout = null;
const ribbonMaterial = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.78, // matte, like cardstock
  metalness: 0.0,
  side: THREE.DoubleSide,
});
const ribbonMesh = new THREE.Mesh(new THREE.BufferGeometry(), ribbonMaterial);
ribbonMesh.frustumCulled = false; // vertices move every frame; bounds go stale
scene.add(ribbonMesh);

// Replace the strip model and state after a topology edit. `seeded` gives
// positions for vertices the current state can't locate (fresh vertices;
// all of them when starting over). `sigma` overrides the inherited
// over/under choice. `formerIds` names the vertices merged into others by a
// join, so their spans carry over (see reconcileStripState).
function rebuildStrips(seeded, fromScratch = false, sigma, formerIds = null) {
  const previous = stripModel;
  stripModel = buildStripModel(graph, previous, stripParams.samplesPerEdge);
  if (sigma !== undefined) stripModel.sigma = sigma;
  stripState = fromScratch
    ? reconcileStripState(null, null, stripModel, seeded, stripParams)
    : reconcileStripState(previous, stripState, stripModel, seeded, stripParams, formerIds);
  if (weave) disposeWeave(weave);
  weave = createWeave(stripModel, stripState, solverParams, stripParams);
  rebuildRibbonBuffers();
  geometryDirty = true;
  unsettle();
  showStats();
}

// The stats box: how many cells of each shape, and how many strips of each
// length, counted in spans (crossing to crossing; one span is one edge
// length, or a resized cell's edge length). What a cut list needs.
const statsBox = document.getElementById("stats");
function showStats() {
  const cells = new Map();
  for (const p of graph.polygons.values()) cells.set(p.verts.length, (cells.get(p.verts.length) || 0) + 1);
  const strips = new Map(); // "5" or "5 loop" -> count
  let spans = 0;
  for (const s of stripModel.strips) {
    const n = s.edgeKeys.length;
    spans += n;
    const key = s.closed ? `${n} loop` : `${n}`;
    strips.set(key, (strips.get(key) || 0) + 1);
  }
  const cellText = [...cells]
    .sort((a, b) => a[0] - b[0])
    .map(([n, k]) => `${k} ${polygonName(n)}${k === 1 ? "" : "s"}`)
    .join(" · ");
  const stripText = [...strips]
    .sort((a, b) => parseInt(a[0], 10) - parseInt(b[0], 10) || a[0].localeCompare(b[0]))
    .map(([key, k]) => `${k} × ${key}`)
    .join(" · ");
  const pieces = new Set(graph.pieces().values()).size;
  const ends = graph.apexVertices().length;
  const row = (label, total, detail) =>
    `<div class="stats-row"><span class="stats-label">${label}</span><span class="stats-total">${total}</span><span class="stats-detail">${detail}</span></div>`;
  statsBox.innerHTML =
    row("Cells", graph.polygons.size, cellText) +
    row("Strips", stripModel.strips.length, stripText ? `${stripText} spans` : "") +
    row("Spans", spans, [`${ends} free end${ends === 1 ? "" : "s"}`, pieces > 1 ? `${pieces} pieces` : ""].filter(Boolean).join(" · "));
}

// Ribbon buffers depend on node counts, which change only on edits.
function rebuildRibbonBuffers() {
  ribbonLayout = createRibbonLayout(stripModel, stripState);
  const geo = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(new Float32Array(3 * ribbonLayout.vertexCount), 3);
  const normal = new THREE.BufferAttribute(new Float32Array(3 * ribbonLayout.vertexCount), 3);
  position.setUsage(THREE.DynamicDrawUsage);
  normal.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute("position", position);
  geo.setAttribute("normal", normal);
  geo.setAttribute("color", new THREE.BufferAttribute(ribbonLayout.color, 3));
  geo.setIndex(new THREE.BufferAttribute(ribbonLayout.index, 1));
  ribbonMesh.geometry.dispose();
  ribbonMesh.geometry = geo;
}

function writeRibbons() {
  const geo = ribbonMesh.geometry;
  writeRibbonMesh(stripModel, ribbonLayout, stripState, stripParams, geo.attributes.position.array, geo.attributes.normal.array);
  geo.attributes.position.needsUpdate = true;
  geo.attributes.normal.needsUpdate = true;
}

// Start a new mesh from a single n-gon.
function seed(n = 6) {
  const { polyVerts, apexVerts } = graph.seedPolygon(n);
  stripModel = null;
  rebuildStrips(seedLayout(polyVerts, apexVerts), true);
}

// A loose piece: one more cell with its triangles, not attached to
// anything, put down where the background was clicked, at the depth of the
// design's middle and facing the camera. It goes only where it is clear of
// every piece already there, as the camera sees them: its outline (with a
// margin for the strip ends) must not meet any piece's convex outline on
// screen. Outlines apart on screen cannot meet in space either. It is grown
// like the rest and attached by joining strip ends (join mode brings it to
// where its ends are paired, see startJoin).
const LOOSE_PIECE_MARGIN = 0.75;
function addLoosePieceAt(clientX, clientY, n) {
  const rect = renderer.domElement.getBoundingClientRect();
  const onScreen = (p) => {
    const s = p.clone().project(camera);
    return { x: ((s.x + 1) / 2) * rect.width, y: ((1 - s.y) / 2) * rect.height };
  };
  const pieceOf = graph.pieces();
  const outlines = new Map(); // piece -> screen points
  const middle = new THREE.Vector3();
  let count = 0;
  for (const v of stripModel.crossings.keys()) {
    const p = crossingPosition(stripModel, stripState, v);
    if (!p) continue;
    const at = new THREE.Vector3(p.x, p.y, p.z);
    middle.add(at);
    count++;
    const piece = pieceOf.get(v);
    if (!outlines.has(piece)) outlines.set(piece, []);
    outlines.get(piece).push(onScreen(at));
  }
  middle.divideScalar(count);

  pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const facing = camera.getWorldDirection(new THREE.Vector3());
  const centre = raycaster.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(facing, middle), new THREE.Vector3());
  if (!centre) return false;
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);

  // the new piece's reach: its strip ends (see seedLayout), plus the margin
  const reach = 1 / (2 * Math.tan(Math.PI / n)) + Math.sqrt(3) / 2 + LOOSE_PIECE_MARGIN;
  const footprint = [];
  for (let i = 0; i < 24; i++) {
    const a = (2 * Math.PI * i) / 24;
    footprint.push(onScreen(centre.clone().addScaledVector(right, reach * Math.cos(a)).addScaledVector(up, reach * Math.sin(a))));
  }
  const mine = convexHull(footprint);
  for (const points of outlines.values()) if (convexOverlap(mine, convexHull(points))) return false;

  const { polyVerts, apexVerts } = graph.addPiece(n);
  const seeded = new Map();
  for (const [v, p] of seedLayout(polyVerts, apexVerts)) {
    const at = centre.clone().addScaledVector(right, p.x).addScaledVector(up, p.y);
    seeded.set(v, { x: at.x, y: at.y, z: at.z });
  }
  rebuildStrips(seeded);
  rebuildTargets();
  return true;
}

// Convex hull of 2D points, counterclockwise (Andrew's monotone chain).
function convexHull(points) {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (const p of pts.reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

// Whether two convex polygons meet: they do unless some edge's normal
// separates them.
function convexOverlap(a, b) {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      const q = poly[(i + 1) % poly.length];
      const nx = q.y - p.y;
      const ny = p.x - q.x;
      if (nx === 0 && ny === 0) continue;
      const span = (pts) => {
        let lo = Infinity;
        let hi = -Infinity;
        for (const r of pts) {
          const d = r.x * nx + r.y * ny;
          lo = Math.min(lo, d);
          hi = Math.max(hi, d);
        }
        return [lo, hi];
      };
      const [alo, ahi] = span(a);
      const [blo, bhi] = span(b);
      if (ahi < blo || bhi < alo) return false;
    }
  }
  return true;
}
seed();

// ---------------------------------------------------------------------------
// The document: graph topology, the over/under bit, and every graph vertex's
// current position (the relaxed shape depends on edit history, so a file
// reopens as it was saved rather than re-relaxing from scratch).
// ---------------------------------------------------------------------------

const round = (x) => Math.round(x * 1e6) / 1e6;

function snapshot() {
  const positions = {};
  for (const v of stripModel.crossings.keys()) {
    const p = crossingPosition(stripModel, stripState, v);
    if (p) positions[v] = [round(p.x), round(p.y), round(p.z)];
  }
  return { version: 1, graph: graph.toJSON(), sigma: stripModel.sigma, positions };
}

// Load a snapshot. Unless `fromScratch`, strips that survive keep their
// current relaxed shape and only vertices the current strips don't have are
// placed from the snapshot - so undo doesn't snap the mesh to an old pose.
// A sigma change can't carry over (every crossing would pass through itself).
// `exactPose` is for edits that only move the weave (a punch): those are
// undone by putting every vertex back where the snapshot has it.
function restore(doc, fromScratch = false, exactPose = false) {
  if (doc?.version !== 1 || !doc.graph || !doc.positions) throw new Error("not a weave graph document");
  resizeNote = "";
  joining = null; // a pull in progress dies with the world it was pulling
  joinNote = "";
  const positions = new Map(Object.entries(doc.positions).map(([v, [x, y, z]]) => [Number(v), { x, y, z }]));
  graph.loadJSON(doc.graph);
  const scratch = fromScratch || exactPose || !stripModel || stripModel.sigma !== doc.sigma;
  if (fromScratch) stripModel = null; // don't inherit colors from an unrelated document
  const seeded = scratch ? positions : new Map([...positions].filter(([v]) => !stripModel.crossings.has(v)));
  rebuildStrips(seeded, scratch, doc.sigma);
  rebuildTargets();
}

// Run `change` (which returns false if it did nothing) as one undoable step.
// The change has already happened when the edit is pushed, so the stack's
// initial redo call is skipped.
function applyEdit(label, change, exactPose = false) {
  const before = snapshot();
  if (!change()) return;
  recordEdit(label, before, snapshot(), exactPose);
}

// Push an edit that has already happened, given the documents before and
// after it.
function recordEdit(label, before, after, exactPose = false) {
  let applied = true;
  app.edit({
    label,
    redo: () => {
      if (applied) applied = false;
      else restore(after, false, exactPose);
    },
    undo: () => restore(before, false, exactPose),
  });
}

let currentMode = { type: "place", n: 6 };

// ---------------------------------------------------------------------------
// Rendering: spheres for concave (placement-target) vertices; the graph
// itself is shown only through the woven strips
// ---------------------------------------------------------------------------

// Markers: soft pearl beads rather than glowing white balls, a little smaller
// and slightly see-through, so they mark the spots without glaring over the
// strips. Each mode keeps its own hue, toned to sit with the strip palette.
const targetGeometry = new THREE.SphereGeometry(0.13, 20, 14);
const marker = (color, emissive, emissiveIntensity = 0.35) =>
  new THREE.MeshStandardMaterial({ color, emissive, emissiveIntensity, roughness: 0.45, transparent: true, opacity: 0.88 });
const targetMaterial = marker(0xf4efe6, 0xf4efe6, 0.22);
const targetMaterialHover = marker(0xf2cc6b, 0x8a6a1e, 0.6);
const deleteTargetMaterial = marker(0xff9a9a, 0xb3283a, 0.55); // glows, so it stands apart from the coral strips
const punchTargetMaterial = marker(0x7fb7d9, 0x1f4a66);
const growTargetMaterial = marker(0x8fc29a, 0x24553a);
const shrinkTargetMaterial = marker(0xe8a05c, 0x6b4217);
const joinTargetMaterial = marker(0xb7a6e0, 0x3d3270);
// one colour per chosen pair of strip ends, cycling (names below must match)
const JOIN_PAIR_COLORS = [0xf2cc6b, 0x7fb7d9, 0xe59bb8, 0x8fc29a, 0xe8a05c, 0xf4efe6];
const JOIN_PAIR_COLOR_NAMES = ["yellow", "blue", "pink", "green", "orange", "white"];
const pairName = (i) => JOIN_PAIR_COLOR_NAMES[i % JOIN_PAIR_COLOR_NAMES.length];

const dirLight = new THREE.DirectionalLight(0xfff1dc, 0.9);
dirLight.position.set(2, 3, 4);
scene.add(dirLight);

// Targets: a sphere on each vertex a click can act on, keyed by vertex id;
// in the modes that act on a whole cell (punch, grow, shrink, delete), one
// in the middle of each cell they apply to, keyed by "cell" + polygon id.
let targetMeshes = new Map();
const targetsGroup = new THREE.Group();
scene.add(targetsGroup);

function rebuildTargets() {
  for (const mesh of targetMeshes.values()) targetsGroup.remove(mesh);
  targetMeshes.clear();

  // pairs chosen for joining survive only while both ends are still ends
  const ends = new Set(graph.apexVertices());
  joinPairs = joinPairs.filter(([u, w]) => ends.has(u) && ends.has(w));
  if (joinPick !== null && !ends.has(joinPick)) joinPick = null;
  rebuildJoinLines();

  const cellMode = CELL_MODES[currentMode.type];
  if (currentMode.type === "join") {
    for (const v of ends) {
      const pair = joinPairs.findIndex((p) => p.includes(v));
      const mat = joinTargetMaterial.clone();
      if (pair !== -1) {
        mat.color.setHex(JOIN_PAIR_COLORS[pair % JOIN_PAIR_COLORS.length]);
        mat.emissive.setHex(JOIN_PAIR_COLORS[pair % JOIN_PAIR_COLORS.length]);
        mat.emissiveIntensity = 0.35;
      } else if (v === joinPick) {
        mat.color.setHex(0xf4efe6);
        mat.emissive.setHex(0xf4efe6);
        mat.emissiveIntensity = 0.6;
      }
      const mesh = new THREE.Mesh(targetGeometry, mat);
      mesh.userData.vertexId = v;
      targetsGroup.add(mesh);
      targetMeshes.set(v, mesh);
    }
  } else if (cellMode) {
    for (const id of cellMode.cells()) {
      const mesh = new THREE.Mesh(targetGeometry, cellMode.material.clone());
      mesh.userData.cellId = id;
      targetsGroup.add(mesh);
      targetMeshes.set("cell" + id, mesh);
    }
  } else {
    for (const v of graph.placementTargets()) {
      const mesh = new THREE.Mesh(targetGeometry, targetMaterial.clone());
      mesh.userData.vertexId = v;
      targetsGroup.add(mesh);
      targetMeshes.set(v, mesh);
    }
  }
  updateHint();
  geometryDirty = true;
  wake();
}

// Graph vertices are located through the strips' crossing table.
function updateRenderGeometry() {
  writeRibbons();

  for (const [v, mesh] of targetMeshes) {
    const p = mesh.userData.cellId !== undefined ? cellCenter(mesh.userData.cellId) : crossingPosition(stripModel, stripState, v);
    if (p) mesh.position.set(p.x, p.y, p.z);
  }

  joinLines.children.forEach((line, i) => {
    const pair = joinPairs[i];
    const a = pair && crossingPosition(stripModel, stripState, pair[0]);
    const b = pair && crossingPosition(stripModel, stripState, pair[1]);
    if (!a || !b) return;
    line.geometry.attributes.position.array.set([a.x, a.y, a.z, b.x, b.y, b.z]);
    line.geometry.attributes.position.needsUpdate = true;
  });
}

// ---------------------------------------------------------------------------
// Joining strip ends. In join mode every strip end (apex) has a marker; two
// clicks make a pair, shown in one colour with a line between them. "Join
// now" draws all the pairs together at once while the rest of the weave
// relaxes around them (rapierWeave.js startPull), and when every pair has
// met, makes each one crossing (WeaveGraph.joinApexes). If some pair can't
// be brought together, nothing is changed.
// ---------------------------------------------------------------------------

let joinPairs = []; // [[u, w], ...] chosen and not yet joined
let joinPick = null; // first end of a pair being chosen
let joining = null; // the pull in progress: { pairs, before, waited }
let joinNote = ""; // how the last join went, for the hint and the status line
let joinWarned = ""; // the pairs the user has been warned about and may join anyway

const joinLines = new THREE.Group();
scene.add(joinLines);

function rebuildJoinLines() {
  for (const line of [...joinLines.children]) {
    line.geometry.dispose();
    joinLines.remove(line);
  }
  if (currentMode.type !== "join" && !joining) return;
  joinPairs.forEach((_, i) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: JOIN_PAIR_COLORS[i % JOIN_PAIR_COLORS.length] }));
    line.frustumCulled = false;
    joinLines.add(line);
  });
}

function handleJoinClick(v) {
  joinNote = "";
  joinWarned = "";
  const pair = joinPairs.findIndex((p) => p.includes(v));
  if (pair !== -1) joinPairs.splice(pair, 1); // click a paired end again to unpair it
  else if (joinPick === null) joinPick = v;
  else if (joinPick === v) joinPick = null;
  else {
    joinPairs.push([joinPick, v]);
    joinPick = null;
  }
  rebuildTargets();
}

// How close the ties must get before the ends count as met, and how long to
// keep waiting once the ropes are fully drawn in.
const JOIN_TIE_REACH = 0.25; // ties at the crossing and this far either side (under the 0.3 a strip runs past its end)
const JOIN_TOLERANCE_THICKNESSES = 2.5;
const JOIN_PATIENCE_FRAMES = 240;
const JOIN_GIVE_UP_FRAMES = 90 * 60; // a minute and a half

function startJoin() {
  if (joining || currentMode.type !== "join" || joinPairs.length === 0) return;
  const check = graph.joinApexes(joinPairs, true);
  if (check.error) {
    joinNote = check.error;
    rebuildTargets();
    return;
  }
  const pairs = joinPairs.map((p) => p.slice());
  // Pairs that cross are nearly always a seam matched up the wrong way
  // round, and joining them drags the weave through itself. Say so once;
  // a second Join now goes ahead.
  const crossed = graph.crossedPairs(pairs);
  const asked = JSON.stringify(pairs);
  if (crossed.length && joinWarned !== asked) {
    joinWarned = asked;
    const [i, j] = crossed[0];
    joinNote = `The ${pairName(i)} and ${pairName(j)} pairs cross each other: joined like that, the weave has to pass through itself. If they are meant to close a seam, swap two of their ends. Or Join now again to join them as they are.`;
    rebuildTargets();
    return;
  }
  joinWarned = "";
  const before = snapshot(); // as it was, for undo and for giving up
  // An end on a loose piece: the piece is picked up and put where its
  // ends meet the ends they are paired with, before anything is pulled.
  // The move is of nodes, like a punch, so only the world is rebuilt.
  if (bringPieces(graph, stripModel, stripState, pairs).length) {
    disposeWeave(weave);
    weave = createWeave(stripModel, stripState, solverParams, stripParams);
    geometryDirty = true;
  }
  const ties = joinTies(graph, stripModel, stripState, pairs, JOIN_TIE_REACH);
  startPull(weave, ties, stripParams.thickness, joinGuides(graph, stripModel, stripState, pairs));
  joining = { pairs, before, waited: 0, steps: 0 };
  joinNote = "";
  rebuildTargets();
  unsettle();
}

// Called every frame while a pull runs.
function advanceJoin() {
  const progress = pullProgress(weave);
  if (!progress) {
    // the world was rebuilt under the pull (a new document, a flip, a strip-size change)
    joining = null;
    joinNote = "The join was interrupted. Nothing was joined.";
    rebuildTargets();
    return;
  }
  const tolerance = JOIN_TOLERANCE_THICKNESSES * stripParams.thickness;
  // a pull paces itself and can slow to a crawl; one that has not arrived
  // in JOIN_GIVE_UP_FRAMES is not going to
  if (++joining.steps > JOIN_GIVE_UP_FRAMES) {
    cancelJoin("The weave could not be brought together without folding it sharply, so the join was given up. Nothing was changed. Ends that are nearer each other, or that face each other, join more easily.");
    return;
  }
  if (!progress.arrived) {
    showStatus(`Joining ${countOf(joining.pairs.length, "pair")}: ${Math.round((100 * progress.frame) / progress.frames)}% (Esc to cancel)`);
    return;
  }
  showStatus(`Joining ${countOf(joining.pairs.length, "pair")}: settling`);
  if (progress.maxGap <= tolerance) {
    finishJoin();
  } else if (++joining.waited > JOIN_PATIENCE_FRAMES) {
    const worst = [...progress.gapByPair].sort((a, b) => b[1] - a[1])[0];
    cancelJoin(`The ${pairName(worst[0])} pair could not be brought together (still ${worst[1].toFixed(2)} apart): the strips do not reach. Nothing was changed.`);
  }
}

function finishJoin() {
  const { pairs, before } = joining;
  endPull(weave, solverParams);
  joining = null;
  const result = graph.joinApexes(pairs);
  if (result.error) {
    // can't happen after the check in startJoin, but leave the design whole
    restore(before, false, true);
    joinNote = result.error;
    rebuildTargets();
    return;
  }
  const formerIds = new Map();
  for (const { kept, removed } of result.welds) formerIds.set(kept, [...(formerIds.get(kept) || []), removed]);
  joinPairs = [];
  rebuildStrips(new Map(), false, undefined, formerIds);
  const cells = result.polygonIds.length;
  joinNote = `Joined ${countOf(pairs.length, "pair")}` + (cells ? `, closing ${countOf(cells, "cell")} between them.` : ".");
  rebuildTargets();
  recordEdit(`Join ${countOf(pairs.length, "pair")} of strip ends`, before, snapshot(), true);
}

// Give up on a pull and put the weave back as it was.
function cancelJoin(note) {
  if (!joining) return;
  const { before } = joining;
  endPull(weave, solverParams);
  joining = null;
  restore(before, false, true);
  joinNote = note;
  rebuildTargets();
}

const countOf = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// A line of text over the canvas for what the info panel's hint can't show
// while it is closed: what join mode is waiting for, and how a join went.
const statusLine = document.getElementById("status-line");
function showStatus(text) {
  if (!statusLine) return;
  statusLine.textContent = text;
  statusLine.hidden = !text;
}

// Only a hexagon lies flat in the weave; every other cell makes it curl one
// way or the other, and those are the cells a punch can turn over.
function punchableCells() {
  const ids = [];
  for (const [id, poly] of graph.polygons) if (poly.verts.length !== 6) ids.push(id);
  return ids;
}

// A cell's size is the length of its sides in standard edge lengths. One
// click in grow or shrink mode changes it by RESIZE_STEP, within limits: a
// cell much under half size has no room for the strips' width, and one much
// over 2.5 only folds up between its neighbours.
const RESIZE_STEP = 1.1;
const MIN_CELL_SIZE = 0.5;
const MAX_CELL_SIZE = 2.5;

function resizableCells(factor) {
  const ids = [];
  for (const [id, poly] of graph.polygons) {
    if (factor > 1 ? poly.size < MAX_CELL_SIZE - 1e-9 : poly.size > MIN_CELL_SIZE + 1e-9) ids.push(id);
  }
  return ids;
}

// The modes whose targets are cells rather than vertices.
const CELL_MODES = {
  punch: { cells: punchableCells, material: punchTargetMaterial },
  grow: { cells: () => resizableCells(RESIZE_STEP), material: growTargetMaterial },
  shrink: { cells: () => resizableCells(1 / RESIZE_STEP), material: shrinkTargetMaterial },
  delete: { cells: deletableCells, material: deleteTargetMaterial },
};

// Every cell can be deleted but the last one of the design.
function deletableCells() {
  return graph.polygons.size > 1 ? [...graph.polygons.keys()] : [];
}

// Middle of a cell: the mean of its vertices' positions.
function cellCenter(polygonId) {
  const poly = graph.polygons.get(polygonId);
  if (!poly) return null;
  const c = { x: 0, y: 0, z: 0 };
  for (const v of poly.verts) {
    const p = crossingPosition(stripModel, stripState, v);
    if (!p) return null;
    c.x += p.x / poly.verts.length;
    c.y += p.y / poly.verts.length;
    c.z += p.z / poly.verts.length;
  }
  return c;
}

// ---------------------------------------------------------------------------
// Mode chooser UI
// ---------------------------------------------------------------------------

const placeButton = document.getElementById("place-mode");
const placeMenuButton = document.getElementById("place-menu-btn");
const placeMenu = document.getElementById("place-menu");
let placeN = 6; // the polygon the add tool places, kept while other tools are in use

const START_POLYGONS = [3, 4, 5, 6, 7, 8];

// Tool icons, on a 24 x 24 grid. A hexagon here is flat on top and bottom.
function hexagonPath(r) {
  const corners = Array.from({ length: 6 }, (_, k) => [12 + r * Math.cos((k * Math.PI) / 3), 12 + r * Math.sin((k * Math.PI) / 3)]);
  return "M" + corners.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(" L") + " Z";
}

// An arrow at `angle` from the middle, from distance `from` to `to`, with
// its head at `to`.
function arrowPath(angle, from, to) {
  const at = (d, turn = 0, back = 0) => {
    const [ux, uy] = [Math.cos(angle), Math.sin(angle)];
    const s = Math.sign(to - from);
    const [hx, hy] = [Math.cos(angle + turn), Math.sin(angle + turn)];
    return `${(12 + ux * d - s * hx * back).toFixed(2)} ${(12 + uy * d - s * hy * back).toFixed(2)}`;
  };
  const head = 2.2;
  return `M${at(from)} L${at(to)} M${at(to, 0.6, head)} L${at(to)} L${at(to, -0.6, head)}`;
}

function edgeArrows(from, to) {
  return Array.from({ length: 6 }, (_, k) => arrowPath(Math.PI / 6 + (k * Math.PI) / 3, from, to)).join(" ");
}

const TOOL_ICONS = {
  // two strip ends, tip to tip, and the line that joins them
  join: `<path d="M2 6 L9.5 12 L2 18 Z M22 6 L14.5 12 L22 18 Z"/><path class="accent" d="M9.5 12 H14.5" stroke-dasharray="1.4 1.4"/>`,
  grow: `<path class="hex" d="${hexagonPath(5.4)}"/><path class="arrows" d="${edgeArrows(7.6, 11)}"/>`,
  shrink: `<path class="hex" d="${hexagonPath(11.3)}"/><path class="arrows" d="${edgeArrows(7.8, 4.6)}"/>`,
  // a dome, turned through to the other side
  punch: `<path d="M3 15 Q12 1 21 15"/><path d="M3 15 Q12 29 21 15" stroke-dasharray="1.6 1.6"/><path d="${arrowPath(Math.PI / 2, -3.5, 7)}"/>`,
  delete: `<path d="${hexagonPath(8)}"/><path class="cross" d="M4 4 L20 20 M20 4 L4 20"/>`,
};

function toolIcon(type) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = TOOL_ICONS[type];
  return svg;
}
let resizeNote = ""; // what the last grow or shrink click did, for the hint
const hint = document.getElementById("hint");

function polygonName(n) {
  return { 3: "triangle", 4: "square", 5: "pentagon", 6: "hexagon", 7: "heptagon", 8: "octagon" }[n] || n + "-gon";
}

// The name with its article: "a hexagon", "an octagon", "an 11-gon".
function aPolygon(n) {
  const name = polygonName(n);
  const vowelSound = /^[aeiou]/.test(name) || /^(8|11|18)/.test(name);
  return (vowelSound ? "an " : "a ") + name;
}

// What a click will do, given the mode and the state of the boundary.
function updateHint() {
  if (currentMode.type === "delete") {
    hint.textContent = deletableCells().length
      ? "Click the marker in a cell to delete it. Any cell can go; what was built on it stays."
      : "The last cell cannot be deleted. To begin again, choose New.";
  } else if (currentMode.type === "punch") {
    hint.textContent = punchableCells().length
      ? "Click the marker in a cell to flip it: the weave around it is pushed through to curl the other way."
      : "Nothing to flip: only cells that are not hexagons make the weave curl.";
  } else if (currentMode.type === "grow" || currentMode.type === "shrink") {
    const grow = currentMode.type === "grow";
    const percent = Math.round((RESIZE_STEP - 1) * 100);
    hint.textContent =
      `Click the marker in a cell to make its sides ${percent}% ${grow ? "longer" : "shorter"}; click again for more. ` +
      `Sizes run from ${MIN_CELL_SIZE * 100}% to ${MAX_CELL_SIZE * 100}% of the standard cell.` +
      (resizeNote ? " " + resizeNote : "");
  } else if (currentMode.type === "join") {
    hint.textContent = joinHint();
  } else if (graph.isClosed()) {
    hint.textContent = "The mesh is closed. Undo, or delete a cell, to keep editing.";
  } else if (graph.concaveVertices().length === 0 && graph.closingSize()) {
    hint.textContent =
      graph.boundaries.length === 1
        ? `One face is left. Click any highlighted vertex to close the mesh with ${aPolygon(graph.closingSize())}.`
        : "Click a highlighted vertex to close the ring it is on with its polygon.";
  } else if (graph.placementTargets().length === 0) {
    hint.textContent =
      graph.apexCount() >= 2
        ? "No cell can be placed, but the strip ends that are left can be joined to each other (Join). Or undo to try another way."
        : "Nothing more can be placed: a single strip end is left on the boundary, and it has nothing to meet. Undo to try another way.";
  } else {
    hint.textContent =
      `Click a highlighted vertex to place ${aPolygon(currentMode.n)}.` +
      (graph.closingSize() ? " A ring with no strip ends left closes with its own polygon, whatever is selected." : "");
  }
  if (currentMode.type === "place")
    hint.textContent += ` Click the background, clear of the design, to start a loose ${polygonName(currentMode.n)}.`;
  showStatus(currentMode.type === "join" && !joining ? joinHint() : "");
  if (joinGo) joinGo.hidden = !(currentMode.type === "join" && joinPairs.length > 0 && !joining);
}

function joinHint() {
  if (joining) return `Joining ${countOf(joining.pairs.length, "pair")}...`;
  if (joinWarned) return joinNote;
  const chosen = joinPairs.length ? `${countOf(joinPairs.length, "pair")} chosen. ` : "";
  const next =
    joinPick !== null
      ? "Now click the end to join it to."
      : joinPairs.length
        ? "Click two more ends for another pair, a paired end to drop its pair, or Join now (Enter) to pull them all together."
        : graph.apexVertices().length < 2
          ? "There are no two strip ends to join."
          : "Click two strip ends to pair them.";
  return (joinNote ? joinNote + " " : "") + chosen + next;
}

// The tool buttons, by mode. A button can be missing when the browser has
// kept an older copy of the page; the rest must still work then.
const toolButtons = new Map();
const joinGo = document.getElementById("join-go");
if (joinGo) joinGo.addEventListener("click", startJoin);
for (const type of ["join", "grow", "shrink", "punch", "delete"]) {
  const btn = document.getElementById(type + "-mode");
  if (!btn) continue;
  toolButtons.set(type, btn);
  btn.prepend(toolIcon(type));
  btn.addEventListener("click", () => setMode({ type }));
}

function setMode(mode) {
  if (joining) return; // not while a pull is running
  currentMode = mode;
  resizeNote = "";
  joinNote = "";
  joinWarned = "";
  joinPick = null;
  for (const [type, btn] of toolButtons) btn.classList.toggle("active", mode.type === type);
  if (mode.type === "place") placeN = mode.n;
  if (placeButton) {
    placeButton.classList.toggle("active", mode.type === "place");
    placeButton.querySelector("svg")?.remove();
    placeButton.prepend(polygonIcon(placeN));
    placeButton.title = `Add ${aPolygon(placeN)}`;
    placeButton.setAttribute("aria-label", placeButton.title);
    for (const btn of placeMenu.children) btn.classList.toggle("active", Number(btn.dataset.n) === placeN);
  }
  rebuildTargets();
}

// The add tool: one button that places the chosen polygon, and a dropdown
// of the polygons to choose from.
function showPlaceMenu(open) {
  placeMenu.hidden = !open;
  placeMenuButton.setAttribute("aria-expanded", String(open));
}

if (placeButton) {
  for (const n of START_POLYGONS) {
    const btn = document.createElement("button");
    btn.className = "mode-btn icon-btn";
    btn.dataset.n = n;
    btn.title = polygonName(n);
    btn.setAttribute("aria-label", polygonName(n));
    btn.setAttribute("role", "menuitem");
    btn.append(polygonIcon(n));
    btn.addEventListener("click", () => {
      showPlaceMenu(false);
      setMode({ type: "place", n });
    });
    placeMenu.append(btn);
  }
  placeButton.addEventListener("click", () => setMode({ type: "place", n: placeN }));
  placeMenuButton.addEventListener("click", () => showPlaceMenu(placeMenu.hidden && !joining));
  document.addEventListener("pointerdown", (e) => {
    if (!placeMenu.hidden && !e.target.closest(".add-tool")) showPlaceMenu(false);
  });
  // Escape closes the menu and nothing else (in join mode it would also
  // drop the pairs), so this listens ahead of the others.
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || placeMenu.hidden) return;
    showPlaceMenu(false);
    e.stopImmediatePropagation();
  }, true);
}
setMode(currentMode);

// Flipping over/under can't be a continuous motion (every crossing would
// have to pass through itself), so rebuild the strips from the current
// crossing positions with the other sigma.
function flipWeave() {
  const positions = new Map([...stripModel.crossings.keys()].map((v) => [v, crossingPosition(stripModel, stripState, v)]));
  rebuildStrips(positions, true, -stripModel.sigma);
  return true;
}

// ---------------------------------------------------------------------------
// Interaction: raycast against target spheres on click/tap
// ---------------------------------------------------------------------------

const raycaster = new THREE.Raycaster();
raycaster.params.Points.threshold = 0.15;
const pointer = new THREE.Vector2();

let pointerDownPos = null;

function onPointerDown(e) {
  pointerDownPos = { x: e.clientX, y: e.clientY };
}

function onPointerUp(e) {
  if (!pointerDownPos) return;
  const dx = e.clientX - pointerDownPos.x;
  const dy = e.clientY - pointerDownPos.y;
  pointerDownPos = null;
  if (Math.hypot(dx, dy) > 6) return; // was a drag (trackball gesture), not a tap
  if (joining) return; // no edits while a pull is running

  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  const meshes = Array.from(targetMeshes.values());
  const hits = raycaster.intersectObjects(meshes, false);
  if (hits.length === 0) {
    // the background, in place mode: a loose piece, if it is clear of the rest
    if (currentMode.type === "place") {
      const n = currentMode.n;
      applyEdit(`Add a loose ${polygonName(n)}`, () => addLoosePieceAt(e.clientX, e.clientY, n));
    }
    return;
  }

  const { vertexId, cellId } = hits[0].object.userData;
  if (currentMode.type === "join") handleJoinClick(vertexId);
  else if (cellId === undefined) handleTargetClick(vertexId);
  else if (currentMode.type === "punch") applyEdit("Flip cell", () => punchAt(cellId), true);
  else if (currentMode.type === "grow") applyEdit("Grow cell", () => resizeCell(cellId, RESIZE_STEP));
  else if (currentMode.type === "shrink") applyEdit("Shrink cell", () => resizeCell(cellId, 1 / RESIZE_STEP));
  else if (currentMode.type === "delete") applyEdit("Delete cell", () => deleteCell(cellId));
}

// Change the length of a cell's sides. The graph records the size; the
// strips are rebuilt from the current ones, which gives every span of that
// cell its new amount of material along the curve it has now, and the
// physics then eases the nodes out to their spacing (see planStrip).
function resizeCell(polygonId, factor) {
  const size = Math.min(Math.max(graph.polygonSize(polygonId) * factor, MIN_CELL_SIZE), MAX_CELL_SIZE);
  if (Math.abs(size - graph.polygonSize(polygonId)) < 1e-9) return false;
  graph.setPolygonSize(polygonId, size);
  const sides = graph.polygons.get(polygonId).verts.length;
  resizeNote = `That ${polygonName(sides)} is now ${Math.round(size * 100)}%.`;
  rebuildStrips(new Map());
  rebuildTargets();
  return true;
}

// Push the weave around a cell through to the other side (see
// punchStripState). Only positions change, so the strips and the ribbon
// buffers stay; the physics world is rebuilt to ease the result in.
function punchAt(polygonId) {
  const center = cellCenter(polygonId);
  if (!center || !punchStripState(stripState, center, solverParams.punchRadius)) return false;
  disposeWeave(weave);
  weave = createWeave(stripModel, stripState, solverParams, stripParams);
  geometryDirty = true;
  unsettle();
  return true;
}

function handleTargetClick(vertexId) {
  if (currentMode.type === "place") {
    // a ring with no strip end left has only one possible polygon, whatever is selected
    const n = graph.closingSize(vertexId) || currentMode.n;
    applyEdit(`Place ${polygonName(n)}`, () => placeAt(vertexId, n));
  }
}

function placeAt(vertexId, n) {
  const record = graph.placePolygon(vertexId, n);
  if (!record) return false;
  if (record.kind === "close") {
    // the closing face adds no vertices or edges: nothing to seed
    rebuildStrips(new Map());
    rebuildTargets();
    return true;
  }
  const existingChain =
    record.kind === "fuse" ? [record.u, ...record.siteVerts] : [record.u, ...record.siteVerts, record.w];
  // The strip model hasn't been rebuilt yet, so it still has every chain
  // vertex (even the one a fuse just merged away).
  const knownPts = existingChain.map((v) => crossingPosition(stripModel, stripState, v));
  const { mid, apex } = seedPlacementPositions(knownPts, record.midVerts.length, record.apexVerts.length);
  const seeded = new Map();
  record.midVerts.forEach((v, i) => seeded.set(v, mid[i]));
  record.apexVerts.forEach((v, i) => seeded.set(v, apex[i]));
  rebuildStrips(seeded);
  rebuildTargets();
  return true;
}

// Delete a cell, whatever was built on it (see WeaveGraph.removePolygon).
// Faces only go, so no vertex is new and nothing needs seeding: the strips
// that are left carry over where they are.
function deleteCell(polygonId) {
  if (!graph.removePolygon(polygonId)) return false;
  rebuildStrips(new Map());
  rebuildTargets();
  return true;
}

renderer.domElement.addEventListener("pointerdown", onPointerDown);
renderer.domElement.addEventListener("pointerup", onPointerUp);
window.addEventListener("keydown", (e) => {
  if (currentMode.type !== "join" || e.target.closest?.("input, textarea, select, dialog")) return;
  if (e.key === "Enter") startJoin();
  else if (e.key === "Escape") {
    if (joining) cancelJoin("Join cancelled. Nothing was changed.");
    else {
      joinPairs = [];
      joinPick = null;
      joinNote = "";
      rebuildTargets();
    }
  }
});

// ---------------------------------------------------------------------------
// Tuning panel: solver parameters and strip geometry
// ---------------------------------------------------------------------------

// Lives in <design-app>'s settings panel. Tuning is a per-user preference,
// not part of the document, so it is kept in its own localStorage entries.

const tuningReset = document.getElementById("tuning-reset");

// slider id -> [params object, key, defaults, decimals, storage key]
// Strip width and thickness reach the physics (plate inertia, crossing
// offsets) only when the world is next rebuilt, i.e. on the next edit.
const sliders = [
  ["stepsPerFrame", solverParams, "stepsPerFrame", DEFAULT_RAPIER_PARAMS, 0],
  ["iterations", solverParams, "iterations", DEFAULT_RAPIER_PARAMS, 0],
  ["curlStiffness", solverParams, "curlStiffness", DEFAULT_RAPIER_PARAMS, 2],
  ["twistStiffness", solverParams, "twistStiffness", DEFAULT_RAPIER_PARAMS, 2],
  ["damping", solverParams, "damping", DEFAULT_RAPIER_PARAMS, 2],
  ["settleLog10", solverParams, "settleLog10", DEFAULT_RAPIER_PARAMS, 1],
  ["punchRadius", solverParams, "punchRadius", DEFAULT_RAPIER_PARAMS, 1],
  ["strip-width", stripParams, "width", DEFAULT_STRIP_PARAMS, 2],
  ["strip-thickness", stripParams, "thickness", DEFAULT_STRIP_PARAMS, 2],
];

function saveParams() {
  try {
    localStorage.setItem(SOLVER_STORAGE_KEY, JSON.stringify(solverParams));
    localStorage.setItem(STRIP_STORAGE_KEY, JSON.stringify({ width: stripParams.width, thickness: stripParams.thickness }));
  } catch {
    // ignore (private browsing, quota, etc.) - tuning still works this session
  }
}

function showSlider([id, params, key, , decimals]) {
  document.getElementById(id).value = params[key];
  document.querySelector(`.val[data-val="${id}"]`).textContent = params[key].toFixed(decimals);
}

for (const slider of sliders) {
  const [id, params, key] = slider;
  showSlider(slider);
  document.getElementById(id).addEventListener("input", (e) => {
    params[key] = parseFloat(e.target.value);
    showSlider(slider);
    saveParams();
    setWeaveParams(weave, solverParams);
    geometryDirty = true;
    unsettle();
  });
}

tuningReset.addEventListener("click", () => {
  for (const slider of sliders) {
    const [, params, key, defaults] = slider;
    params[key] = defaults[key];
    showSlider(slider);
  }
  saveParams();
  setWeaveParams(weave, solverParams);
  geometryDirty = true;
  unsettle();
});

// ---------------------------------------------------------------------------
// <design-app>: menu, files and autosave. Undo/redo goes through applyEdit.
// ---------------------------------------------------------------------------

// Save as, where the browser has no file picker to save with (Safari,
// Firefox). <design-app> then falls back to downloading the document under
// the name it already has, "untitled.weave.json" for a new one, without
// asking: nothing can be saved under a name of the user's choosing unless
// the browser itself is set to ask where each download goes. <design-app>
// does use showSaveFilePicker when there is one, so a small one is supplied
// here: it asks for the name, and hands back just enough of a file handle
// to write to, which downloads the text under that name. Where the file
// lands is up to the browser (its downloads folder, or its own panel if it
// is set to ask). Browsers with the real picker (Chrome, Edge) are left
// alone. If <design-app> grows a name prompt of its own, this can go.
//
// The name is asked for in a dialog of the page's own, not with prompt():
// the download then starts from the click on its Save button, like any
// download the user starts. After a prompt(), Safari set to ask where each
// download goes saved without asking; with this dialog it asks again
// (both seen in Safari by the user, not in a test here).
const DOCUMENT_SUFFIX = ".weave.json";

function askFileName(suggested) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "name-dialog";
    const form = document.createElement("form");
    form.method = "dialog";
    const label = document.createElement("label");
    label.textContent = "Save as";
    const input = document.createElement("input");
    input.type = "text";
    input.value = suggested;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.required = true;
    const suffix = document.createElement("span");
    suffix.textContent = DOCUMENT_SUFFIX;
    const row = document.createElement("div");
    row.className = "name-row";
    row.append(input, suffix);
    const buttons = document.createElement("div");
    buttons.className = "name-buttons";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "Save";
    save.className = "primary";
    buttons.append(cancel, save);
    label.append(row);
    form.append(label, buttons);
    dialog.append(form);
    let answer = null;
    form.addEventListener("submit", () => {
      answer = input.value;
    });
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.append(dialog);
    dialog.showModal();
    input.select();
  });
}

if (!("showSaveFilePicker" in globalThis)) {
  globalThis.showSaveFilePicker = async ({ suggestedName = `untitled${DOCUMENT_SUFFIX}` } = {}) => {
    const shown = suggestedName.endsWith(DOCUMENT_SUFFIX) ? suggestedName.slice(0, -DOCUMENT_SUFFIX.length) : suggestedName;
    const typed = await askFileName(shown);
    if (typed === null || !typed.trim()) throw new DOMException("Save cancelled", "AbortError");
    // a name, not a path, with the document suffix once
    let name = typed.trim().replace(/[\\/:*?"<>|]+/g, "-");
    for (const suffix of [DOCUMENT_SUFFIX, ".json", ".weave"]) {
      if (name.toLowerCase().endsWith(suffix)) name = name.slice(0, -suffix.length);
    }
    name = (name || "untitled") + DOCUMENT_SUFFIX;
    let text = "";
    return {
      name,
      createWritable: async () => ({
        write: async (data) => {
          text = String(data);
        },
        close: async () => {
          const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
          const a = document.createElement("a");
          a.href = url;
          a.download = name;
          document.body.appendChild(a);
          a.click();
          a.remove();
          // not at once: Safari can drop a download whose address is taken back too soon
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        },
      }),
    };
  };
}

// <design-app> asks before New or Open throws away unsaved work, with
// confirm(), which shows the browser's own alert. It awaits the answer, so
// a confirm() that returns a promise works there: this one asks in a dialog
// like the page's others. Nothing else here calls confirm(). If
// <design-app> grows a dialog of its own, this can go.
function askConfirm(message) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "name-dialog";
    const form = document.createElement("form");
    form.method = "dialog";
    const label = document.createElement("label");
    label.textContent = message;
    const buttons = document.createElement("div");
    buttons.className = "name-buttons";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const discard = document.createElement("button");
    discard.type = "submit";
    discard.textContent = "Discard";
    discard.className = "primary";
    buttons.append(cancel, discard);
    form.append(label, buttons);
    dialog.append(form);
    let answer = false;
    form.addEventListener("submit", () => (answer = true));
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}

globalThis.confirm = askConfirm;

// ---------------------------------------------------------------------------
// Cut sheets: the strips as pieces to cut out of card (see cutSheets.js).
// A dialog takes the sizes, shows the cut list and how it packs, and offers
// one SVG cut file per sheet and a PDF map with every piece labelled. Each
// file downloads from a click of its own, so a browser that asks where to
// save does ask. Settings are a preference, kept in localStorage.
// ---------------------------------------------------------------------------

const CUT_SETTINGS_KEY = "triaxial.cutSheets";

function loadCutSettings() {
  const settings = { ...DEFAULT_CUT_SETTINGS };
  try {
    const raw = JSON.parse(localStorage.getItem(CUT_SETTINGS_KEY) || "{}");
    for (const key of Object.keys(settings)) {
      if (typeof raw[key] === typeof settings[key] && (typeof raw[key] !== "number" || Number.isFinite(raw[key]))) settings[key] = raw[key];
    }
  } catch {}
  return settings;
}

function downloadFile(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const mmText = (mm) => (mm >= 1000 ? `${(mm / 1000).toFixed(2)} m` : `${Math.round(mm)} mm`);
const inText = (mm) => `${(mm / 25.4).toFixed(1)} in`;

function openCutSheets() {
  const settings = loadCutSettings();
  const list = cutList(stripModel);
  const points = [...graph.vertices.keys()].map((v) => {
    const p = crossingPosition(stripModel, stripState, v);
    return [p.x, p.y, p.z];
  });
  const { widest, narrowest } = modelWidths(points); // in spans

  const dialog = document.createElement("dialog");
  dialog.className = "cut-dialog";
  dialog.innerHTML = `
    <form method="dialog">
      <h2>Cut sheets</h2>
      <p class="cut-model"></p>
      <div class="cut-grid">
        <label>Span length <span><input name="spanMM" type="number" min="1" step="0.1"> mm</span></label>
        <label>or fit widest to <span><input name="fitIn" type="number" min="0.5" step="0.1"> in</span></label>
        <label>Strip width <span><input name="widthMM" type="number" min="0.5" step="0.5"> mm</span></label>
        <label>Extra at each end <span><input name="endMM" type="number" min="0" step="1"> mm</span></label>
        <label class="cut-check"><input name="holes" type="checkbox"> Holes at the crossings <span><input name="holeMM" type="number" min="0.5" step="0.5"> mm</span></label>
        <label>Sheet <span><input name="sheetIn" type="number" min="2" step="0.5"> in square</span></label>
        <label>Margin <span><input name="marginIn" type="number" min="0" step="0.125"> in</span></label>
        <label class="cut-check"><input name="spares" type="checkbox"> Fill leftover room with spares</label>
      </div>
      <p class="cut-warning" hidden></p>
      <table class="cut-list"><thead><tr><th>Spans</th><th>Cut length</th><th>Strips</th></tr></thead><tbody></tbody></table>
      <p class="cut-summary"></p>
      <div class="cut-files"></div>
      <div class="cut-buttons"><button type="submit">Close</button></div>
    </form>`;
  const form = dialog.querySelector("form");
  const field = (name) => form.elements.namedItem(name);
  for (const key of Object.keys(settings)) {
    const input = field(key);
    if (input.type === "checkbox") input.checked = settings[key];
    else input.value = settings[key];
  }
  field("fitIn").value = ((widest * settings.spanMM) / 25.4).toFixed(1);

  const update = (from) => {
    for (const key of Object.keys(settings)) {
      const input = field(key);
      if (input.type === "checkbox") settings[key] = input.checked;
      else if (Number.isFinite(input.valueAsNumber) && input.valueAsNumber >= 0) settings[key] = input.valueAsNumber;
    }
    if (from === "fitIn" && field("fitIn").valueAsNumber > 0 && widest > 0) {
      settings.spanMM = Math.round(((field("fitIn").valueAsNumber * 25.4) / widest) * 10) / 10;
      field("spanMM").value = settings.spanMM;
    } else if (from !== "fitIn") {
      field("fitIn").value = ((widest * settings.spanMM) / 25.4).toFixed(1);
    }
    field("holeMM").disabled = !settings.holes;
    try {
      localStorage.setItem(CUT_SETTINGS_KEY, JSON.stringify(settings));
    } catch {}

    const [lo, hi] = [narrowest * settings.spanMM, widest * settings.spanMM];
    dialog.querySelector(".cut-model").textContent =
      `The model is ${narrowest.toFixed(1)} to ${widest.toFixed(1)} spans across, narrowest to widest: ` +
      `${(lo / 25.4).toFixed(1)} to ${(hi / 25.4).toFixed(1)} in (${Math.round(lo / 10)} to ${Math.round(hi / 10)} cm) at this span length.`;

    const warnings = [];
    if (settings.widthMM > maxWidthMM(settings.spanMM)) warnings.push(`Strips wider than ${maxWidthMM(settings.spanMM).toFixed(1)} mm cannot lie flat at this span length.`);
    if (settings.holes && settings.holeMM >= settings.widthMM) warnings.push("The holes are as wide as the strips.");
    if (settings.holes && settings.endMM < settings.widthMM * 0.87) warnings.push(`With holes, give each end at least ${Math.ceil(settings.widthMM * 0.87)} mm so the crossing strips overlap fully.`);

    const rows = groupCutList(list, settings);
    dialog.querySelector(".cut-list tbody").innerHTML = rows
      .map((g) => `<tr><td>${g.spans}${g.closed ? " loop" : ""}${Math.abs(g.units - g.spans) > 1e-6 ? ` (${g.units.toFixed(2)})` : ""}</td><td>${Math.round(g.cutMM)} mm</td><td>${g.count}</td></tr>`)
      .join("");

    const layout = layoutSheets(list, settings);
    if (layout.tooLong.length) {
      warnings.push(`${layout.tooLong.length} strip${layout.tooLong.length === 1 ? " is" : "s are"} longer than the sheet's diagonal (${Math.round(layout.usable * Math.SQRT2)} mm) and left out. Shorten the span length or use a bigger sheet.`);
    }
    const warning = dialog.querySelector(".cut-warning");
    warning.hidden = !warnings.length;
    warning.textContent = warnings.join(" ");

    const woven = list.reduce((sum, s) => sum + s.units * settings.spanMM, 0);
    const spares = layout.sheets.reduce((n, s) => n + s.pieces.filter((p) => p.spare).length, 0);
    dialog.querySelector(".cut-summary").textContent =
      `${list.length} strips, ${mmText(woven + 2 * settings.endMM * list.length)} of strip in all, on ${layout.sheets.length} sheet${layout.sheets.length === 1 ? "" : "s"}` +
      (layout.sheets.length ? ` (${layout.sheets.map((s) => `${s.pieces.length} strips, ${mmText(cuttingLengthMM(s))} of cutting`).join("; ")})` : "") +
      (spares ? `, with ${spares} spare${spares === 1 ? "" : "s"}` : "") + ".";

    const files = dialog.querySelector(".cut-files");
    files.replaceChildren();
    layout.sheets.forEach((sheet, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = `Sheet ${i + 1} (SVG)`;
      b.addEventListener("click", () => downloadFile(`triaxial cut sheet ${i + 1}.svg`, sheetSVG(sheet, settings), "image/svg+xml"));
      files.append(b);
    });
    if (layout.sheets.length) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "primary";
      b.textContent = "Map (PDF)";
      b.addEventListener("click", () => downloadFile("triaxial cut sheets map.pdf", mapPDF(layout.sheets, settings, "Triaxial cut sheets"), "application/pdf"));
      files.append(b);
    }
  };
  form.addEventListener("input", (event) => update(event.target.name));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  update();
  dialog.showModal();
}

// A regular n-gon resting on a side, centred top to bottom.
function polygonIcon(n) {
  const angles = Array.from({ length: n }, (_, k) => Math.PI / 2 + Math.PI / n + (2 * Math.PI * k) / n);
  const ys = angles.map((a) => Math.sin(a));
  const dy = -(Math.min(...ys) + Math.max(...ys)) / 2;
  const points = angles.map((a) => `${(0.85 * Math.cos(a)).toFixed(3)},${(0.85 * (Math.sin(a) + dy)).toFixed(3)}`);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "-1 -1 2 2");
  svg.setAttribute("aria-hidden", "true");
  const polygon = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
  polygon.setAttribute("points", points.join(" "));
  svg.append(polygon);
  return svg;
}

// Which polygon a new design starts from. <design-app> has already
// discarded the old document when it sends app-new, so there is nothing to
// cancel back to: Escape gives a hexagon, as New always did.
function askStartPolygon() {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "name-dialog";
    const form = document.createElement("form");
    form.method = "dialog";
    const label = document.createElement("label");
    label.textContent = "Start the new design from";
    const buttons = document.createElement("div");
    buttons.className = "name-buttons start-buttons";
    let answer = 6;
    for (const n of START_POLYGONS) {
      const b = document.createElement("button");
      b.type = "submit";
      b.title = polygonName(n);
      b.setAttribute("aria-label", polygonName(n));
      b.append(polygonIcon(n));
      if (n === 6) b.className = "primary";
      b.addEventListener("click", () => (answer = n));
      buttons.append(b);
    }
    form.append(label, buttons);
    dialog.append(form);
    dialog.addEventListener("cancel", () => (answer = 6));
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.append(dialog);
    dialog.showModal();
    buttons.querySelector(".primary").focus();
  });
}

app.setMenu([
  { id: "flip", label: "Swap over/under" },
  { id: "reset-view", label: "Reset view" },
  { id: "cut-sheets", label: "Cut sheets\u2026", separatorBefore: true },
]);

app.addEventListener("menu-select", (event) => {
  const { id } = event.detail;
  if (id === "flip") {
    applyEdit("Swap over/under", flipWeave);
  } else if (id === "reset-view") {
    controls.reset();
  } else if (id === "cut-sheets") {
    openCutSheets();
  }
});

app.addEventListener("app-save", (event) => {
  event.detail.setText(JSON.stringify(snapshot()));
});

app.addEventListener("app-open", (event) => {
  try {
    restore(JSON.parse(event.detail.text), true);
  } catch (e) {
    alert(`Could not open ${event.detail.name}: ${e.message}`);
  }
});

app.addEventListener("app-new", async () => {
  seed(await askStartPolygon());
  rebuildTargets();
});

// Registering this listener is what asks for the autosaved draft, so it
// comes after everything restore() depends on.
app.addEventListener("app-restore", (event) => {
  try {
    restore(JSON.parse(event.detail.text), true);
  } catch {
    // an unreadable draft isn't worth an alert; the seed is still there
  }
});

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

const physicsStatus = document.getElementById("physics-status");

function frame() {
  rafId = 0;

  if (!settled) {
    const moved = stepWeave(weave, solverParams);
    quietFrames = moved < 10 ** solverParams.settleLog10 ? quietFrames + 1 : 0;
    settled = quietFrames >= SETTLE_FRAMES;
    geometryDirty = true;
    if (joining) advanceJoin();
  }
  physicsStatus.textContent = settled ? "Physics: paused (settled)." : "Physics: running.";

  if (geometryDirty) {
    updateRenderGeometry();
    geometryDirty = false;
  }
  controls.update(); // a 'change' here calls wake() for the next frame
  renderer.render(scene, camera);

  if (!settled) wake();
}
wake();
