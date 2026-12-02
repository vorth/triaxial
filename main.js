import * as THREE from "three";
import { TrackballControls } from "three/addons/controls/TrackballControls.js";
import { WeaveGraph } from "./weaveGraph.js";
import { DEFAULT_STRIP_PARAMS, buildStripModel, createRibbonLayout, writeRibbonMesh, crossingPosition } from "./strips.js";
import { seedPlacementPositions } from "./seeding.js";
import { reconcileStripState, punchStripState } from "./stripState.js";
import { DEFAULT_RAPIER_PARAMS, initRapier, createWeave, setWeaveParams, stepWeave, disposeWeave } from "./rapierWeave.js";

// ---------------------------------------------------------------------------
// Scene setup
// ---------------------------------------------------------------------------

const app = document.querySelector("design-app");
await Promise.all([customElements.whenDefined("design-app"), initRapier()]);

const container = document.getElementById("viewport");

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x14161a);

const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
camera.position.set(0, 0, 8);

// preserveDrawingBuffer: frames are drawn only on demand, so the browser
// must be able to repaint the canvas from the last one.
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
container.appendChild(renderer.domElement);

scene.add(new THREE.AmbientLight(0xffffff, 1.0));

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
  roughness: 0.55,
  metalness: 0.0,
  side: THREE.DoubleSide,
});
const ribbonMesh = new THREE.Mesh(new THREE.BufferGeometry(), ribbonMaterial);
ribbonMesh.frustumCulled = false; // vertices move every frame; bounds go stale
scene.add(ribbonMesh);

// Replace the strip model and state after a topology edit. `seeded` gives
// positions for vertices the current state can't locate (fresh vertices;
// all of them when starting over). `sigma` overrides the inherited
// over/under choice.
function rebuildStrips(seeded, fromScratch = false, sigma) {
  const previous = stripModel;
  stripModel = buildStripModel(graph, previous, stripParams.samplesPerEdge);
  if (sigma !== undefined) stripModel.sigma = sigma;
  stripState = fromScratch
    ? reconcileStripState(null, null, stripModel, seeded, stripParams)
    : reconcileStripState(previous, stripState, stripModel, seeded, stripParams);
  if (weave) disposeWeave(weave);
  weave = createWeave(stripModel, stripState, solverParams, stripParams);
  rebuildRibbonBuffers();
  geometryDirty = true;
  unsettle();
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
  const after = snapshot();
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

const targetGeometry = new THREE.SphereGeometry(0.164, 16, 12);
const targetMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.5, roughness: 0.4 });
const targetMaterialHover = new THREE.MeshStandardMaterial({ color: 0xffd24c, emissive: 0x6b4a1a, roughness: 0.4 });
const deleteTargetMaterial = new THREE.MeshStandardMaterial({ color: 0xff5c5c, emissive: 0x6b1a1a, roughness: 0.4 });
const punchTargetMaterial = new THREE.MeshStandardMaterial({ color: 0x5cc8ff, emissive: 0x1a4a6b, roughness: 0.4 });
const growTargetMaterial = new THREE.MeshStandardMaterial({ color: 0x6fdc8c, emissive: 0x1a5a2c, roughness: 0.4 });
const shrinkTargetMaterial = new THREE.MeshStandardMaterial({ color: 0xffa94d, emissive: 0x6b3d0f, roughness: 0.4 });

const dirLight = new THREE.DirectionalLight(0xffffff, 0.6);
dirLight.position.set(2, 3, 4);
scene.add(dirLight);

// Targets: a sphere on each vertex a click can act on, keyed by vertex id;
// in the modes that act on a whole cell (punch, grow, shrink), one in the
// middle of each cell they apply to, keyed by "cell" + polygon id.
let targetMeshes = new Map();
const targetsGroup = new THREE.Group();
scene.add(targetsGroup);

function rebuildTargets() {
  for (const mesh of targetMeshes.values()) targetsGroup.remove(mesh);
  targetMeshes.clear();

  const cellMode = CELL_MODES[currentMode.type];
  if (cellMode) {
    for (const id of cellMode.cells()) {
      const mesh = new THREE.Mesh(targetGeometry, cellMode.material.clone());
      mesh.userData.cellId = id;
      targetsGroup.add(mesh);
      targetMeshes.set("cell" + id, mesh);
    }
  } else {
    const isDeleteMode = currentMode.type === "delete";
    const candidateVerts = isDeleteMode ? graph.deletionTargets() : graph.placementTargets();
    for (const v of candidateVerts) {
      const mat = isDeleteMode ? deleteTargetMaterial : targetMaterial;
      const mesh = new THREE.Mesh(targetGeometry, mat.clone());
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
};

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

const polygonGroup = document.getElementById("polygon-group");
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
    hint.textContent = "Click a highlighted vertex to delete its cell (only removable if nothing was built on it).";
  } else if (currentMode.type === "punch") {
    hint.textContent = punchableCells().length
      ? "Click the marker in a cell to punch it: the weave around it is pushed through to curl the other way."
      : "Nothing to punch: only cells that are not hexagons make the weave curl.";
  } else if (currentMode.type === "grow" || currentMode.type === "shrink") {
    const grow = currentMode.type === "grow";
    const percent = Math.round((RESIZE_STEP - 1) * 100);
    hint.textContent =
      `Click the marker in a cell to make its sides ${percent}% ${grow ? "longer" : "shorter"}; click again for more. ` +
      `Sizes run from ${MIN_CELL_SIZE * 100}% to ${MAX_CELL_SIZE * 100}% of the standard cell.` +
      (resizeNote ? " " + resizeNote : "");
  } else if (graph.boundary.length === 0) {
    hint.textContent = "The mesh is closed. Undo, or delete the last cell, to keep editing.";
  } else if (graph.closingSize()) {
    hint.textContent = `One face is left. Click any highlighted vertex to close the mesh with ${aPolygon(graph.closingSize())}.`;
  } else if (graph.apexCount() === 1) {
    hint.textContent = "Nothing more can be placed: one strip end is left on the boundary, and it has nothing to meet. Undo to try another way.";
  } else {
    hint.textContent = `Click a highlighted vertex to place ${aPolygon(currentMode.n)}.`;
  }
}

// The tool buttons, by mode. A button can be missing when the browser has
// kept an older copy of the page; the rest must still work then.
const toolButtons = new Map();
for (const type of ["grow", "shrink", "punch", "delete"]) {
  const btn = document.getElementById(type + "-mode");
  if (!btn) continue;
  toolButtons.set(type, btn);
  btn.addEventListener("click", () => setMode({ type }));
}

function setMode(mode) {
  currentMode = mode;
  resizeNote = "";
  for (const [type, btn] of toolButtons) btn.classList.toggle("active", mode.type === type);
  for (const btn of polygonGroup.querySelectorAll(".mode-btn")) {
    btn.classList.toggle("active", mode.type === "place" && parseInt(btn.dataset.n, 10) === mode.n);
  }
  rebuildTargets();
}

for (const btn of polygonGroup.querySelectorAll(".mode-btn[data-n]")) {
  btn.addEventListener("click", () => setMode({ type: "place", n: parseInt(btn.dataset.n, 10) }));
}
rebuildTargets();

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

  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  const meshes = Array.from(targetMeshes.values());
  const hits = raycaster.intersectObjects(meshes, false);
  if (hits.length === 0) return;

  const { vertexId, cellId } = hits[0].object.userData;
  if (cellId === undefined) handleTargetClick(vertexId);
  else if (currentMode.type === "punch") applyEdit("Punch", () => punchAt(cellId), true);
  else if (currentMode.type === "grow") applyEdit("Grow cell", () => resizeCell(cellId, RESIZE_STEP));
  else if (currentMode.type === "shrink") applyEdit("Shrink cell", () => resizeCell(cellId, 1 / RESIZE_STEP));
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
    // the last face of a mesh has only one possible size, whatever is selected
    const n = graph.closingSize() || currentMode.n;
    applyEdit(`Place ${polygonName(n)}`, () => placeAt(vertexId, n));
  } else if (currentMode.type === "delete") {
    applyEdit("Delete cell", () => deleteAt(vertexId));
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

function deleteAt(vertexId) {
  if (!graph.deleteAt(vertexId)) return false;
  rebuildStrips(new Map());
  rebuildTargets();
  return true;
}

renderer.domElement.addEventListener("pointerdown", onPointerDown);
renderer.domElement.addEventListener("pointerup", onPointerUp);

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

const START_POLYGONS = [3, 4, 5, 6, 7, 8];

app.setMenu([
  { id: "flip", label: "Flip over/under" },
  { id: "reset-view", label: "Reset view" },
  ...START_POLYGONS.map((n, i) => ({ id: `start-${n}`, label: `Start over with ${aPolygon(n)}`, separatorBefore: i === 0 })),
]);

app.addEventListener("menu-select", (event) => {
  const { id } = event.detail;
  if (id === "flip") {
    applyEdit("Flip over/under", flipWeave);
  } else if (id === "reset-view") {
    controls.reset();
  } else if (id.startsWith("start-")) {
    const n = Number(id.slice("start-".length));
    applyEdit(`Start over with ${aPolygon(n)}`, () => {
      seed(n);
      rebuildTargets();
      return true;
    });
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

app.addEventListener("app-new", () => {
  seed();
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
