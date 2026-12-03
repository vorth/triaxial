// rapierWeave.js
// Strip mechanics on the Rapier physics engine.
//
// Each strip is a chain of thin rigid plates, one per segment of the strip
// state (stripState.js: nodes at fixed material spacing, one width vector
// per segment). A plate's local frame is the strip frame: X = width, Y =
// along the strip (node j -> j+1), Z = thickness. Joints:
//   - between neighbouring plates of a strip: a generic joint at the shared
//     node that locks all relative translation (inextensible) and rotation
//     around Z (no swerve). Curl (around X) and twist (around Y) are left
//     free, each held by a joint motor with target angle 0: Rapier's motors
//     are how a joint axis gets a spring, so these are springs pulling back
//     toward a straight, flat strip, not drivers.
//   - at every crossing: the two strips are pinned (no sliding). A revolute
//     joint joins a point on each plate's face, offset thickness/2 along Z
//     toward the other strip, so over/under is fixed by construction. Its
//     axis is both plates' Z, so the strips' Z axes stay aligned and only
//     the crossing angle is free.
// There are no colliders (no self-contact yet); plates get their mass from
// setAdditionalMassProperties.
//
// A world built from a freshly edited state does not start at its true
// constraints: plate lengths and the swerve lock are eased in over the
// first frames (see advanceEase).
//
// The strip state stays the hand-off point: after every step, node
// positions and width vectors are written back from plate poses, so
// crossingPosition, rendering, saving and edit reconciliation all work
// unchanged. Material coordinates (arc, passS) never change, since crossings
// don't slide. Edits rebuild the world from the reconciled state.

import RAPIER from "@dimforge/rapier3d-compat";
import { updateDirectors } from "./stripState.js";
import { quatFromFrame, quatConj, quatMul, quatAxisAngle, rotate } from "./quat.js";

export const DEFAULT_RAPIER_PARAMS = {
  stepsPerFrame: 1,
  iterations: 8, // Rapier solver iterations per step (more = joints hold better)
  curlStiffness: 1, // 0..1, log-mapped motor stiffness around the plate's X;
  // softer lets strips buckle between crossings instead of the sheet doming
  twistStiffness: 1, // 0..1, log-mapped motor stiffness around the plate's Y,
  // then scaled by TWIST_OVER_CURL
  damping: 0.1, // fraction of velocity removed per step; 0.5 and up settles
  // too slowly to see a pentagon dome within seconds
  easeFrames: 30, // steps over which a rebuilt world eases from the state it
  // was handed to its true constraints (see advanceEase); 0 turns easing off
  settleLog10: -4, // the weave counts as settled (and stops stepping) once no
  // node moves more than 10^settleLog10 per frame; read by main.js, not Rapier
  punchRadius: 3, // how far from a cell's middle a punch reaches, in edge
  // lengths (stripState.js punchStripState); read by main.js, not Rapier.
  // Measured on seven meshes: at 1.5 the cell pops straight back, at 2.5 a
  // cap of four pentagons still does, at 3 every punch held for 40 seconds
};

const DT = 1 / 60;
const PLATE_MASS = 1;

let ready = null;
export function initRapier() {
  if (!ready) ready = RAPIER.init();
  return ready;
}

// Slider 0..1 -> motor stiffness 10^2..10^4. Motors are acceleration-based,
// so this is the squared natural frequency, independent of plate mass.
// Measured on a pentagon session: much below 10^3 strips crumple between
// crossings (bends over 100 degrees at 30); above 10^4 the shape barely
// changes and the strip joints start to stretch (1.2% at 10^6).
export function motorStiffnessFor(x) {
  return 10 ** (2 + 2 * Math.min(Math.max(x, 0), 1));
}

// How much stiffer twist is than curl at the same slider setting. A ribbon
// curls freely but can only twist by stretching its edges, so the mesh
// should take up curvature as curl. With the two equal the solver splits it
// evenly and spans settle visibly twisted. Measured over 24 random
// 10-placement sessions, the worst span's twist at rest has median 41
// degrees at ratio 1, 29 at 10 and 19 at 30, while the worst strip-joint
// stretch goes 0.13%, 0.22%, 0.26% and curl kinks sharpen: the stiffer
// twist is, the more the other constraints give instead.
export const TWIST_OVER_CURL = 10;

// Fraction of velocity removed per step -> Rapier damping coefficient
// (Rapier scales velocity by 1 / (1 + dt * d) each step).
function dampingFor(f) {
  const c = Math.min(Math.max(f, 0), 0.99);
  return c / ((1 - c) * DT);
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function normalize(a, fallback) {
  const len = Math.hypot(a[0], a[1], a[2]);
  return len > 1e-12 ? [a[0] / len, a[1] / len, a[2] / len] : fallback;
}

// Plate frame for segment j of a strip (nodes j -> j+1), from the state.
function segmentFrame(state, st, j) {
  const m = st.nodeCount;
  const a = 3 * (st.nodeOffset + j);
  const b = 3 * (st.nodeOffset + ((j + 1) % m));
  const pos = state.position;
  const pa = [pos[a], pos[a + 1], pos[a + 2]];
  const pb = [pos[b], pos[b + 1], pos[b + 2]];
  const Y = normalize(sub(pb, pa), [0, 1, 0]);
  const w = [state.width[a], state.width[a + 1], state.width[a + 2]];
  const wd = dot(w, Y);
  const X = normalize([w[0] - wd * Y[0], w[1] - wd * Y[1], w[2] - wd * Y[2]], normalize(cross(Y, [0, 0, 1]), [1, 0, 0]));
  const Z = cross(X, Y);
  const length = Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
  return { center: [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2], X, Y, Z, length };
}

function configureSprings(weave, handle, params) {
  const raw = weave.world.impulseJoints.raw;
  const curl = motorStiffnessFor(params.curlStiffness);
  const twist = TWIST_OVER_CURL * motorStiffnessFor(params.twistStiffness);
  raw.jointConfigureMotorModel(handle, RAPIER.JointAxis.AngX, RAPIER.MotorModel.AccelerationBased);
  raw.jointConfigureMotorModel(handle, RAPIER.JointAxis.AngY, RAPIER.MotorModel.AccelerationBased);
  // critically damped springs
  raw.jointConfigureMotorPosition(handle, RAPIER.JointAxis.AngX, 0, curl, 2 * Math.sqrt(curl));
  raw.jointConfigureMotorPosition(handle, RAPIER.JointAxis.AngY, 0, twist, 2 * Math.sqrt(twist));
}

// Which plate of a strip holds material coordinate s, and where along it.
function platePoint(state, stripId, s) {
  const st = state.strips[stripId];
  const segs = st.closed ? st.nodeCount : st.nodeCount - 1;
  let u = (s - st.sStart) / st.h;
  if (st.closed) u = ((u % segs) + segs) % segs;
  const j = Math.min(Math.max(Math.floor(u), 0), segs - 1);
  return { j, f: u - j - 0.5 };
}

// Build a Rapier world for `model` from `state` (a reconciled strip state).
// The returned weave owns the world; call disposeWeave before dropping it.
export function createWeave(model, state, params, stripParams) {
  const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
  world.timestep = DT;
  world.numSolverIterations = params.iterations;
  // halfLen[i][j]: current half-length of plate j of strip i (see easing)
  const weave = { world, model, state, plates: [], springJoints: [], halfLen: [], ease: null, pull: null };
  const easeFrames = params.easeFrames ?? 0;
  const ease = { frame: 0, frames: easeFrames, plates: [], joints: [], pins: [] };

  const damp = dampingFor(params.damping);
  const W = stripParams.width;
  const T = stripParams.thickness;

  // plates
  for (const st of state.strips) {
    const segs = st.closed ? st.nodeCount : st.nodeCount - 1;
    const h = st.h;
    const inertia = {
      x: (PLATE_MASS * (h * h + T * T)) / 12,
      y: (PLATE_MASS * (W * W + T * T)) / 12,
      z: (PLATE_MASS * (W * W + h * h)) / 12,
    };
    const bodies = [];
    const halfLen = new Float64Array(segs).fill(h / 2);
    weave.halfLen.push(halfLen);
    for (let j = 0; j < segs; j++) {
      const f = segmentFrame(state, st, j);
      if (easeFrames > 0 && f.length > 1e-9 && Math.abs(f.length - h) > EASE_MIN_STRETCH * h) {
        halfLen[j] = f.length / 2;
        ease.plates.push({ halfLen, j, from: f.length / 2, to: h / 2 });
      }
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(f.center[0], f.center[1], f.center[2])
        .setRotation(quatFromFrame(f.X, f.Y, f.Z))
        .setAdditionalMassProperties(PLATE_MASS, { x: 0, y: 0, z: 0 }, inertia, { x: 0, y: 0, z: 0, w: 1 })
        .setLinearDamping(damp)
        .setAngularDamping(damp)
        .setCanSleep(false); // sleeping can freeze a mesh that is still slowly relaxing
      bodies.push(world.createRigidBody(desc));
    }
    weave.plates.push(bodies);
  }

  // strip joints: no stretch, no swerve; curl and twist springs
  const M = RAPIER.JointAxesMask;
  const locked = M.LinX | M.LinY | M.LinZ | M.AngZ;
  state.strips.forEach((st, i) => {
    const bodies = weave.plates[i];
    const halfLen = weave.halfLen[i];
    const h = st.h;
    const pairs = st.closed ? bodies.length : bodies.length - 1;
    for (let j = 0; j < pairs; j++) {
      const jb = (j + 1) % bodies.length;
      const a = bodies[j];
      const b = bodies[jb];
      const data = RAPIER.JointData.generic({ x: 0, y: halfLen[j], z: 0 }, { x: 0, y: -halfLen[jb], z: 0 }, { x: 1, y: 0, z: 0 }, locked);
      const joint = world.createImpulseJoint(data, a, b, true);
      // A closed strip on a non-orientable mesh comes back with its width
      // vector flipped across the seam; let that joint rest half-twisted.
      const seam = j === bodies.length - 1 && dot(rotate(a.rotation(), [1, 0, 0]), rotate(b.rotation(), [1, 0, 0])) < 0;
      const base = seam ? { x: 0, y: 1, z: 0, w: 0 } : { x: 0, y: 0, z: 0, w: 1 };
      if (seam) joint.setFrameX2(base);
      // Swerve the state arrives with (new material is laid along a seeded
      // curve): the rotation about Z that the lock would otherwise remove
      // in a single step.
      let swerve = 0;
      if (easeFrames > 0) {
        const q = quatMul(quatMul(quatConj(a.rotation()), b.rotation()), base);
        swerve = 2 * Math.atan2(q.z, q.w);
        if (swerve > Math.PI) swerve -= 2 * Math.PI;
        if (swerve < -Math.PI) swerve += 2 * Math.PI;
        if (Math.abs(swerve) < EASE_MIN_SWERVE) swerve = 0;
      }
      const lengthEased = halfLen[j] !== h / 2 || halfLen[jb] !== h / 2;
      if (swerve !== 0 || lengthEased) {
        const e = { joint, halfLen, ja: j, jb, base, swerve };
        ease.joints.push(e);
        if (swerve !== 0) joint.setFrameX2(swerveFrame(base, swerve));
      }
      configureSprings(weave, joint.handle, params);
      weave.springJoints.push(joint.handle);
    }
  });

  // crossings: pinned, faces touching, Z axes aligned
  for (const c of model.crossings.values()) {
    if (c.passes.length !== 2) continue;
    const [A, B] = c.passes.map((pass, k) => {
      const s = state.passS[2 * c.index + k];
      const { j, f } = platePoint(state, pass.strip, s);
      const body = weave.plates[pass.strip][j];
      const halfLen = weave.halfLen[pass.strip];
      const q = body.rotation();
      return { body, f, j, halfLen, y: f * 2 * halfLen[j], Y: rotate(q, [0, 1, 0]), Z: rotate(q, [0, 0, 1]) };
    });
    if (A.body === B.body) continue;
    // Direction from pass A toward pass B, by the over/under rule: pass A
    // sits on the side of n = tA x tB given by contactSign.
    let toB = normalize(cross(A.Y, B.Y), null);
    if (toB) {
      const sgn = -state.contactSign[c.index];
      toB = [sgn * toB[0], sgn * toB[1], sgn * toB[2]];
    } else {
      toB = A.Z; // parallel strips: keep whatever side they are on now
    }
    const sideA = dot(toB, A.Z) < 0 ? -1 : 1;
    const sideB = dot(toB, B.Z) < 0 ? 1 : -1;
    const data = RAPIER.JointData.revoluteWithAxes(
      { x: 0, y: A.y, z: (sideA * T) / 2 },
      { x: 0, y: B.y, z: (sideB * T) / 2 },
      { x: 0, y: 0, z: 1 },
      { x: 0, y: 0, z: dot(A.Z, B.Z) < 0 ? -1 : 1 },
    );
    const pin = world.createImpulseJoint(data, A.body, B.body, true);
    const st = state.strips;
    if (A.halfLen[A.j] !== st[c.passes[0].strip].h / 2 || B.halfLen[B.j] !== st[c.passes[1].strip].h / 2) {
      ease.pins.push({ joint: pin, A, B, zA: (sideA * T) / 2, zB: (sideB * T) / 2 });
    }
  }
  if (ease.plates.length || ease.joints.length) weave.ease = ease;

  readBack(weave);
  return weave;
}

// Apply changed tuning to a live weave.
export function setWeaveParams(weave, params) {
  weave.world.numSolverIterations = params.iterations;
  if (!weave.pull) setDamping(weave, params.damping); // a pull has its own damping until it ends
  for (const handle of weave.springJoints) configureSprings(weave, handle, params);
}

// Advance one frame and write plate poses back into the strip state.
// Returns how far the fastest node moved, so the caller can tell when the
// weave has settled. (Plate velocities are no use for that: they keep a
// floor of solver jitter long after the shape has stopped changing.) While
// the world is still easing in it reports Infinity: easing starts from
// rest, so its first frames can be quieter than any settle threshold.
export function stepWeave(weave, params) {
  const busy = weave.ease !== null || weave.pull !== null;
  for (let k = 0; k < params.stepsPerFrame; k++) {
    if (weave.ease) advanceEase(weave);
    if (weave.pull) advancePull(weave);
    weave.world.step();
  }
  const moved = readBack(weave);
  return busy ? Infinity : moved;
}

// Pulling. To join strip ends that are apart, the ends are first drawn
// together while everything else relaxes around them: every tie (a pair of
// material points, see stripState.js joinTies) gets a rope joint, a limit on
// how far apart its two points may be. All ropes start at the distance
// their points are at and shorten together, in step, to `slack`. Rapier's
// rope has a fixed length, so each rope is replaced every step while it
// shortens. The ropes stay until endPull. The pull does not survive a
// rebuild of the world, so the caller must not edit while it runs.
//
// `slack` should be about a strip thickness: the two strips that cross at
// one end can be stacked the other way round from the two at the other end,
// and then no shape brings both pairs of strips into exact contact.
//
// While it pulls, the weave moves with much less damping (PULL_DAMPING).
// The usual damping is a drag against the world, which holds the middle of
// a sheet back while its ends are drawn together, so the sheet crumples
// into hairpin folds instead of rising into one arch. Measured rolling an
// 8 x 3 sheet of hexagons end to end (three pairs, 15.6 apart): with the
// usual damping the sharpest bend left between two plates was 13, 113 or
// 117 degrees depending on the speed of the pull; with 0.02 it was 10 to 12
// at every speed.
const PULL_DAMPING = 0.02;

// Guiding. Ropes only say how far apart two points may be, so by
// themselves they leave the weave free to bring the ends together any way
// it likes, and it likes bad ways: a long sheet folds into a figure of
// eight, a narrow one arrives with a full twist in it (both measured; see
// CLAUDE.md). So the pull starts with the ends held like two hands would
// hold them. For each pair of ends, one strip's end plate at u and the
// plate it has to meet at w are tied by a fixed joint whose frames are
// moved every step, taking the w plate, as seen from the u plate, through
// the rest of the turn it has to make (stripState.js joinGuides) while
// drawing it in:
// - its orientation turns at a steady rate about the guide's axis;
// - the line from one end to the other turns at half that rate, and its
//   length is the chord of a circular arc with the same material in it and
//   that much turn: what the ends of a sheet do when it is rolled up evenly.
// When the turn is a whole one about a chosen axis (a flat sheet rolling
// up), that is exact for every point of the sheet, not just the far end:
// a point x of the way along has made x of the turn and stands on the arc
// that far round. So crossings along the way (the guide's stations) are
// held to the u plate the same way. Without them a long row rolls up from
// both ends, two tall arms standing on a flat middle, and the arms flop
// over (a row of 16 hexagons came out folded into a figure of eight).
// The guide stops GUIDE_STANDOFF short, because it knows the ends only as
// rigid frames and they never match exactly; the ropes take over from
// there, starting at whatever length they find.
//
// Pacing. A weave answers slowly: turn its ends faster than the bend can
// travel inward and the ends fold over on themselves while the middle has
// not moved (measured on a row of 10 hexagons: 47 degrees between
// neighbouring plates halfway through an eight second pull, back to 14
// within three seconds once the pull was held still). So the pull's clock
// runs at full speed only while the sharpest bend in the weave stays under
// a limit, slows as the bend goes over it, and all but stops PACE_BAND
// beyond. The limit is what the weave started with, plus what the turn
// asks for if it is shared evenly along the way, plus PACE_MARGIN.
const GUIDE_STANDOFF = 0.4;
const ROPE_FRAMES_AFTER_GUIDE = 60;
const PACE_MARGIN = (12 * Math.PI) / 180;
const PACE_BAND = (15 * Math.PI) / 180;
const PACE_SLOWEST = 0.05;
const GUIDE_PATIENCE = 240;

// The sharpest bend between neighbouring plates of a strip, in radians.
function sharpestBend(weave) {
  let least = 1;
  for (const bodies of weave.plates) {
    let before = null;
    for (const body of bodies) {
      const y = rotate(body.rotation(), [0, 1, 0]);
      if (before) least = Math.min(least, dot(before, y));
      before = y;
    }
  }
  return Math.acos(Math.max(-1, least));
}

const sinc = (x) => (Math.abs(x) < 1e-6 ? 1 : Math.sin(x) / x);

function worldPoint(end) {
  const t = end.body.translation();
  const p = rotate(end.body.rotation(), [end.anchor.x, end.anchor.y, end.anchor.z]);
  return [t.x + p[0], t.y + p[1], t.z + p[2]];
}

// `guides` (optional) are stripState.js joinGuides for the same pairs.
export function startPull(weave, ties, slack, guides = []) {
  const pull = { ties: [], guides: [], frame: 0, frames: 0, clock: 0, guideFrames: 0, ropeFrames: 0, roped: false, slack, bend0: 0, bendPerTurn: 0 };
  let far = 0;
  for (const tie of ties) {
    const a = tiePoint(weave, tie.a);
    const b = tiePoint(weave, tie.b);
    if (a.body === b.body) continue;
    const entry = { pair: tie.pair, a, b, start: 0, joint: null };
    entry.start = tieGap(entry);
    far = Math.max(far, entry.start);
    pull.ties.push(entry);
  }
  let turnMost = 0;
  let bendPerTurn = 0;
  for (const guide of guides) {
    const a = tiePoint(weave, guide.a);
    const b = tiePoint(weave, guide.b);
    if (a.body === b.body) continue;
    const toA = quatConj(a.body.rotation()); // world to the u plate's frame
    const local = (v) => {
      const angle = Math.hypot(v[0], v[1], v[2]);
      return { angle, axis: angle > 1e-9 ? rotate(toA, [v[0] / angle, v[1] / angle, v[2] / angle]) : [1, 0, 0] };
    };
    const from = worldPoint(a);
    const chord = rotate(toA, sub(worldPoint(b), from));
    const length = Math.hypot(chord[0], chord[1], chord[2]);
    if (length < 1e-6) continue;
    const turn = local(guide.turn);
    const standoff = Math.min(GUIDE_STANDOFF, length);
    turnMost = Math.max(turnMost, turn.angle);
    // the turn shared evenly over the plates between the two ends
    bendPerTurn = Math.max(bendPerTurn, (turn.angle * 2 * weave.halfLen[guide.a.strip][0]) / Math.max(length, 1));
    if (!guide.stations) {
      // an arc that has `theta` of its turn already
      pull.guides.push({
        a,
        b,
        relative: quatMul(toA, b.body.rotation()), // the w plate's orientation, seen from the u plate
        turn,
        joint: null,
        theta: guide.theta,
        chord: [chord[0] / length, chord[1] / length, chord[2] / length],
        length,
        standoff,
      });
      continue;
    }
    // a roll: the way across the axis, how long it is, and how much of the
    // whole turn brings the ends to the standoff
    const axis = rotate(a.body.rotation(), turn.axis); // in world space from here on
    const reach = sub(worldPoint(b), from);
    const across = sub(reach, [0, 1, 2].map((i) => axis[i] * dot(reach, axis)));
    const span = Math.hypot(across[0], across[1], across[2]);
    if (span < 1e-6) continue;
    const along = [across[0] / span, across[1] / span, across[2] / span];
    const angle = turn.angle * (1 - standoff / span);
    // The plates held, in order along the way: u's, the stations', w's.
    // Each is tied to the one before it, not all to u's: ten rigid ties
    // from one small plate to plates far away are more than the solver can
    // satisfy (measured: errors of over an edge length), a chain it can.
    const way = (end) => dot(sub(worldPoint(end), from), along);
    const held = [];
    for (const station of guide.stations) {
      const at = tiePoint(weave, station);
      const x = way(at);
      if (at.body === a.body || at.body === b.body || x < 0.05 * span || x > 0.95 * span) continue;
      held.push({ end: at, x });
    }
    held.sort((p, q) => p.x - q.x);
    // w's is tied to u's all the same, so that the ends arrive exactly;
    // a chain alone lets its small errors add up on the way there
    const start = { end: a, x: 0 };
    let before = start;
    for (const next of [...held, { end: b, x: span, last: true }]) {
      if (next.last) before = start;
      const toBefore = quatConj(before.end.body.rotation());
      const offset = sub(worldPoint(next.end), worldPoint(before.end));
      const x = next.x - before.x;
      pull.guides.push({
        a: before.end,
        b: next.end,
        relative: quatMul(toBefore, next.end.body.rotation()),
        turn: { axis: rotate(toBefore, axis), angle: turn.angle },
        joint: null,
        roll: { part: x / span, x, rest: rotate(toBefore, sub(offset, [along[0] * x, along[1] * x, along[2] * x])), along: rotate(toBefore, along), span, angle },
      });
      before = next;
    }
  }
  // about a second, plus three quarters of a second per edge length of the
  // longest way to go, and never more than eight seconds
  const frames = Math.round(Math.min(Math.max(60 + 45 * far, 60), 480));
  if (pull.guides.length) {
    pull.guideFrames = Math.max(frames, Math.round(60 + (120 * turnMost) / Math.PI));
    pull.ropeFrames = ROPE_FRAMES_AFTER_GUIDE;
  } else {
    pull.ropeFrames = frames;
    pull.roped = true;
  }
  pull.frames = pull.guideFrames + pull.ropeFrames;
  pull.bend0 = sharpestBend(weave);
  pull.bendPerTurn = bendPerTurn;
  weave.pull = pull;
  setDamping(weave, PULL_DAMPING);
  return pull.ties.length;
}

// Where the pull stands: whether the ropes are down to their final length,
// and the widest gap left, overall and per pair.
export function pullProgress(weave) {
  const pull = weave.pull;
  if (!pull) return null;
  const gapByPair = new Map();
  let maxGap = 0;
  for (const tie of pull.ties) {
    const gap = tieGap(tie);
    maxGap = Math.max(maxGap, gap);
    gapByPair.set(tie.pair, Math.max(gapByPair.get(tie.pair) || 0, gap));
  }
  return { arrived: pull.clock >= pull.frames, frame: pull.clock, frames: pull.frames, maxGap, gapByPair };
}

// Take the ropes off and put the usual damping back.
export function endPull(weave, params) {
  if (!weave.pull) return;
  for (const tie of weave.pull.ties) if (tie.joint) weave.world.removeImpulseJoint(tie.joint, true);
  for (const guide of weave.pull.guides) if (guide.joint) weave.world.removeImpulseJoint(guide.joint, true);
  weave.pull = null;
  setDamping(weave, params.damping);
}

function setDamping(weave, fraction) {
  const damp = dampingFor(fraction);
  for (const bodies of weave.plates) {
    for (const b of bodies) {
      b.setLinearDamping(damp);
      b.setAngularDamping(damp);
    }
  }
}

// The plate carrying material coordinate s of a strip, and the point's
// place on it. A coordinate past the end of an open strip is held to the
// end of its last plate.
function tiePoint(weave, { strip, s }) {
  const { j, f } = platePoint(weave.state, strip, s);
  const along = Math.min(Math.max(f, -0.5), 0.5) * 2 * weave.halfLen[strip][j];
  return { body: weave.plates[strip][j], anchor: { x: 0, y: along, z: 0 } };
}

function tieGap(tie) {
  const p = worldPoint(tie.a);
  const q = worldPoint(tie.b);
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

function advancePull(weave) {
  const pull = weave.pull;
  if (pull.clock >= pull.frames) return; // ropes are at their final length; they just hold now
  pull.frame++;
  const smooth = (t) => t * t * (3 - 2 * t);
  const world = weave.world;

  // how fast the clock may run, given the sharpest bend allowed this far along
  const pace = (done) => {
    const over = sharpestBend(weave) - (pull.bend0 + pull.bendPerTurn * done + PACE_MARGIN);
    return Math.min(Math.max(1 - over / PACE_BAND, PACE_SLOWEST), 1);
  };

  if (pull.clock < pull.guideFrames) {
    // A guide the weave will not follow is let go of: when the clock has
    // crawled for GUIDE_PATIENCE steps the guides come off and the ropes
    // take over from wherever things are.
    const speed = pace(smooth(pull.clock / pull.guideFrames));
    pull.crawled = speed < 0.25 ? (pull.crawled || 0) + 1 : 0;
    pull.clock = pull.crawled > GUIDE_PATIENCE ? pull.guideFrames : Math.min(pull.clock + speed, pull.guideFrames);
    const k = smooth(pull.clock / pull.guideFrames);
    for (const g of pull.guides) {
      // the pose, in the u plate's frame, of the plate being guided: how
      // far it has turned, and where its tie point is
      let turned;
      let offset;
      if (g.roll) {
        const { part, x, rest, along, span, angle } = g.roll;
        const whole = angle * k; // of the far end
        const mine = whole * part;
        turned = quatAxisAngle(g.turn.axis, mine);
        const side = cross(g.turn.axis, along);
        // along the arc: radius span / whole, angle `mine` round it
        const forward = Math.abs(whole) < 1e-6 ? x : (span / whole) * Math.sin(mine);
        const up = Math.abs(whole) < 1e-6 ? 0 : (span / whole) * (1 - Math.cos(mine));
        const carried = rotate(turned, rest);
        offset = [0, 1, 2].map((i) => forward * along[i] + up * side[i] + carried[i]);
      } else {
        turned = quatAxisAngle(g.turn.axis, g.turn.angle * k);
        const theta = g.theta + (2 * Math.PI - g.theta) * k;
        const whole = sinc(g.theta / 2);
        const arc = whole > 0.05 ? sinc(theta / 2) / whole : 1 - k; // chord now over chord at the start
        const length = g.standoff + arc * (g.length - g.standoff);
        const along = rotate(quatAxisAngle(g.turn.axis, (g.turn.angle * k) / 2), g.chord);
        offset = [length * along[0], length * along[1], length * along[2]];
      }
      const anchor = { x: g.a.anchor.x + offset[0], y: g.a.anchor.y + offset[1], z: g.a.anchor.z + offset[2] };
      if (g.joint) world.removeImpulseJoint(g.joint, true);
      g.joint = world.createImpulseJoint(RAPIER.JointData.fixed(anchor, { x: 0, y: 0, z: 0, w: 1 }, g.b.anchor, quatConj(quatMul(turned, g.relative))), g.a.body, g.b.body, true);
    }
    return;
  }

  if (!pull.roped) {
    // hand over: the guides come off, the ropes start from where things are
    for (const g of pull.guides) {
      if (g.joint) world.removeImpulseJoint(g.joint, true);
      g.joint = null;
    }
    // and take as long as what is left needs (about a second, plus three
    // quarters of a second per edge length; a guide that was let go of may
    // have left a long way)
    let left = 0;
    for (const tie of pull.ties) {
      tie.start = tieGap(tie);
      left = Math.max(left, tie.start);
    }
    pull.ropeFrames = Math.round(Math.min(Math.max(60 + 45 * left, ROPE_FRAMES_AFTER_GUIDE), 480));
    pull.frames = pull.guideFrames + pull.ropeFrames;
    pull.roped = true;
  }
  pull.clock = Math.min(pull.clock + pace(1), pull.frames);
  const k = smooth((pull.clock - pull.guideFrames) / pull.ropeFrames);
  for (const tie of pull.ties) {
    const length = pull.slack + Math.max(tie.start - pull.slack, 0) * (1 - k);
    if (tie.joint) world.removeImpulseJoint(tie.joint, true);
    tie.joint = world.createImpulseJoint(RAPIER.JointData.rope(length, tie.a.anchor, tie.b.anchor), tie.a.body, tie.b.body, true);
  }
}

// Easing. A state fresh from an edit breaks the hard constraints wherever
// material is new: a new span is one unit of material laid along a seeded
// curve that is rarely one unit long (0.6 to 2.1 measured), and the seeded
// curve swerves. Handing that to the solver as it stands makes it close
// every gap in one step, and the kick crumples the neighbourhood into
// twisted shapes that never relax. Instead the world starts out exactly as
// seeded - plates as long as their segments, strip joints resting at the
// seeded swerve - and both are eased to their true values (plate length h,
// swerve 0) over the first params.easeFrames steps. An edit made before
// the easing has finished simply starts it again from wherever the plates
// are by then.
const EASE_MIN_STRETCH = 0.002; // fraction of h; below this a plate is just h
const EASE_MIN_SWERVE = 0.002; // radians

function swerveFrame(base, angle) {
  return quatMul(base, { x: 0, y: 0, z: -Math.sin(angle / 2), w: Math.cos(angle / 2) });
}

function advanceEase(weave) {
  const ease = weave.ease;
  ease.frame++;
  const t = Math.min(ease.frame / ease.frames, 1);
  const done = t >= 1;
  const k = done ? 1 : t * t * (3 - 2 * t);
  for (const p of ease.plates) p.halfLen[p.j] = done ? p.to : p.from + (p.to - p.from) * k;
  for (const e of ease.joints) {
    e.joint.setAnchor1({ x: 0, y: e.halfLen[e.ja], z: 0 });
    e.joint.setAnchor2({ x: 0, y: -e.halfLen[e.jb], z: 0 });
    if (e.swerve !== 0) e.joint.setFrameX2(done ? e.base : swerveFrame(e.base, e.swerve * (1 - k)));
  }
  for (const p of ease.pins) {
    p.joint.setAnchor1({ x: 0, y: p.A.f * 2 * p.A.halfLen[p.A.j], z: p.zA });
    p.joint.setAnchor2({ x: 0, y: p.B.f * 2 * p.B.halfLen[p.B.j], z: p.zB });
  }
  if (done) weave.ease = null;
}

export function disposeWeave(weave) {
  weave.world.free();
}

// Node positions and width vectors from plate poses. A node shared by two
// plates is the midpoint of their joined ends (they agree up to the joint
// error); an open strip's end nodes are its end plates' outer ends.
// Returns the largest distance any node moved.
function readBack(weave) {
  const { state, plates } = weave;
  const pos = state.position;
  let moved = 0;
  state.strips.forEach((st, i) => {
    const bodies = plates[i];
    const halfLen = weave.halfLen[i];
    const ends = bodies.map((b, j) => {
      const t = b.translation();
      const q = b.rotation();
      const Y = rotate(q, [0, halfLen[j], 0]);
      return {
        lo: [t.x - Y[0], t.y - Y[1], t.z - Y[2]],
        hi: [t.x + Y[0], t.y + Y[1], t.z + Y[2]],
        X: rotate(q, [1, 0, 0]),
      };
    });
    const m = st.nodeCount;
    const segs = bodies.length;
    for (let k = 0; k < m; k++) {
      const before = st.closed ? ends[(k - 1 + segs) % segs] : ends[k - 1];
      const after = ends[k];
      let p;
      if (before && after) p = [(before.hi[0] + after.lo[0]) / 2, (before.hi[1] + after.lo[1]) / 2, (before.hi[2] + after.lo[2]) / 2];
      else p = before ? before.hi : after.lo;
      const j = 3 * (st.nodeOffset + k);
      moved = Math.max(moved, Math.hypot(p[0] - pos[j], p[1] - pos[j + 1], p[2] - pos[j + 2]));
      pos.set(p, j);
      state.width.set((after || before).X, j);
    }
  });
  state.prev.set(pos);
  updateDirectors(state);
  return moved;
}
