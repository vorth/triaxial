# triaxial — weave graph designer

A vanilla-JS, no-build-step Three.js app for designing "weave graphs": polygonal
cells joined vertex-to-vertex, with a triangle filling every gap between them.
Serve the directory with `python3 serve.py` and open http://localhost:8000.

Run tests with `npm test` (Node's built-in test runner; `npm install` first
for the one dev dependency, Rapier). Run it after any change to
`weaveGraph.js`, `strips.js`, `stripState.js` or `rapierWeave.js`.

## App shell (design-app)

`index.html` wraps the app in the `<design-app>` web component
(https://github.com/vorth/design-app), loaded by absolute URL from GitHub
Pages (unpinned). It supplies the nav bar, menu, file New/Open/Save
(`.weave.json`), undo/redo and autosave (key `triaxial.weave`); the canvas
and toolbar sit in its default slot, help in `slot="info"`, solver tuning in
`slot="settings"` (tuning stays in its own localStorage, not the document).

Document = `{ version: 1, graph: WeaveGraph.toJSON(), sigma, positions }`,
positions being every graph vertex's `crossingPosition` (the graph's
polygons carry a `size` when a cell has been resized). Every edit goes
through `applyEdit` in `main.js`: undo/redo restore whole-document snapshots
rather than calling `deleteAt`. A restore carries surviving strips over
(`reconcileStripState`) and seeds only the vertices the current strips lack;
opening a file or a sigma change rebuilds from scratch.

## Mesh topology (weaveGraph.js)

A weave graph is a mesh of alternating "face polygons", polygons with three or more sides,
and "weave triangles".
The whole structure is a 2-manifold, except for a boundary, or several boundaries.
Away from any boundary, every edge adjoins a face polygon and a weave triangle, 
so there are always three face polygons around a weave triangle, 
and N weave triangles around a face polygon with N sides.
These invariants are broken at a boundary, as we'll see below.
Note that face polygons can be triangular themselves,
but such triangles never count as *weave* triangles; the two classes remain distinct.
For the rest of the document, we'll use "polygon" to mean "face polygon", 
and "triangle" to mean "weave triangle".

A *boundary* of the mesh is a cycle of edges, all bounding weave triangles.
Since only weave triangles are exposed, a boundary edge is ready for a new
face polygon to be attached.  The triangles on the boundary are either
pointing out, away from the interior of the mesh, or pointing into the interior.
An outward triangle has two edges on the boundary; an inward triangle has only one.
We call the outward ones *apex* triangles.

As a cycle of edges, a boundary is also a cycle of vertices. 
There are three kinds of vertices on that cycle:
- *type A* join two edges of an apex triangle
- *type B* join one edge of an apex triangle and one edge of an inward triangle
- *type C* join edges of two inward triangles
Type A vertices are interspersed around the boundary, breaking it up
into separate *nesting sites* for new face polygons.  A nesting site has
the pattern ABA, ABBA, ABCBA, ABCCBA, and so on, with zero or more C vertices,
one or more B vertices, and exactly two A vertices.
The application highlights *nesting vertices*, those of type B or C, where
the user can click to nest a new face polygon at that nesting site.
Clicking any nesting vertex within a nesting site is equivalent.

**Placing an n-gon on a site with `k` nesting vertices** (`A-left, s1..sk,
A-right`, so `k+2` existing vertices total) has three cases, keyed off how
`n` compares to `k+2`:
- `n > k+2` (**normal**): generate `n-k-2` fresh mid-vertices via the
  fitted-polygon seeding (below), fan triangles around the remaining open
  edges.
- `n == k+2` (**joinEdge**): exact fit, no fresh vertices — close the
  polygon through the existing chain directly and bridge `A-left` to
  `A-right` with one new edge + triangle.  This consumes two apex triangles
  and produces one, so the overall count drops by one.
- `n == k+1` (**fuse**): one too many existing vertices for a plain closure
  — merge `A-left` and `A-right` into a single vertex (which becomes a
  new, single-vertex nesting site itself, still open on one side).
  This consumes two apex triangles and produces zero new ones,
  so the overall count drops by two.
- `n < k+1`: fails outright (too many existing vertices for the requested
  polygon).

Two of the cases above reduce the overall count of apex triangles on that boundary.
This corresponds to an edge boundary shrinking, and the mesh closing in on itself.
A boundary with fewer than two apexes has no nesting site (a site needs two
different apexes to flank it):
- **No apex** (**close**): the boundary is a ring of `k` nesting vertices
  around one missing face, and the only placement is that `k`-gon, at any
  boundary vertex (`closingSize()`, `_placeClosing`). It adds a face and
  nothing else: no vertex, edge or triangle, so the strips are already
  complete before it goes in. Afterwards the boundary is empty and the mesh
  is closed. The UI places the `k`-gon whatever polygon is selected.
- **One apex**: nothing can be placed (`placePolygon` returns null, there
  are no targets). The apex is a strip end with nothing left to meet; a
  face there would have to touch the apex twice. An earlier version of this
  spec allowed a `k`-gon here too, but no such face exists. The mesh is
  still a sound open weave, and it can never be closed: a design that is
  meant to close must not pass through this state (joinEdge with two
  apexes left, or fuse with three).
- A **fuse of the last two apexes** is refused when it would leave a ring of
  fewer than 3 vertices (a single vertex `s` on the far side): the two apex
  triangles both contain `s`, so merging them would make them share an edge.

A design starts from one polygon of any size (`seedPolygon(n)`; the menu has
a Start over entry for 3 to 8 sides, the same sizes as the toolbar, and New gives a hexagon). With that and
the closing placement the app can build closed polyhedral weaves: triangle,
three squares, triangle is the triangular prism, the smallest design that is
a single strip (18 spans through 9 crossings, each crossed twice).

Deletion is the exact structural inverse of whichever case placed a polygon,
gated on the polygon still being a "leaf" (`childCount === 0` — nothing has
been placed on any vertex it created since). On a closed mesh the only
deletable cell is the closing one.
More needs to be specified about deletion, since the code is not working at the moment.

**Seeding fresh vertex positions** (`seeding.js`'s `seedPlacementPositions`):
the fresh polygon vertices come from the unit-edge regular n-gon that best
fits the site's existing chain (least squares over rigid motions; the chain
is matched to n-gon vertices `0..m-1`, the fresh ones are read off the
rest). Edges between fresh vertices are then exactly one unit, and the two
edges joining them to the chain are as close to a unit as the chain allows.
Physics relaxation finishes the job. Triangles (`n=3`) have no fresh
vertices.

This replaced the chord-ratio construction (`D = A + R(n)·(C − B)` slid
along the chain, `R(n) = sin(3π/n) / sin(π/n)`), which only looked at the
chain's last three points and extrapolated from them. On a flat hexagonal
mesh a new hexagon comes out the same either way, but once the mesh had
left the plane chord-ratio seeded spans 0.6 to 3.4 units long with 100° of
twist between neighbouring plates, and the mesh never recovered from that
start. Chord-ratio is still the fallback for a collinear chain, where no
fit exists.

**The seed polygon's boundary triangles should be equilateral**, not
isosceles — the apex radius must be the polygon's apothem (`R·cos(π/n)`)
plus a unit equilateral triangle's height (`√3/2`), total `√3` for a
hexagon. A hardcoded guess
(`hexR + 0.85`) was wrong by ~6.5% and silently stretched two of each
triangle's three edges; this is the kind of "looks plausible, isn't derived"
constant to be suspicious of elsewhere in the seed/layout code.

Only a hexagon seed is flat: at a crossing of a flat n-gon with equilateral
triangles a strip makes an angle of `240° − 360°/n`, which is straight
(180°) only for `n = 6`, so every other seed domes as soon as the physics
runs.

## Woven strips (strips.js)

Strips are read off the weave graph, never stored in it: a strip goes
straight through each degree-4 vertex (opposite neighbors in the
`degree4VertexNeighbors()` ring) and ends only at apexes. Over/under is one
global bit `sigma` plus a local Tait-sign rule per crossing (uses
`firstSectorIsPolygon`), so it never conflicts and needs no orientability.
Three layers: `StripModel` (topology: node chains, crossings as contact
pairs with fixed over/under; rebuilt on graph edits), `StripState`
(`stripState.js`: nodes at fixed material spacing `nodeSpacing` = 0.25, one
width vector per segment, crossing table `passS`), and the render-only
ribbon mesh. StripState is the only home of positions: graph vertices are
located only through `crossingPosition()`, and edits go through
`reconcileStripState` (span-by-span carry-over; every newly generated span
gets exactly its wanted length of material, `edgeLength` = 1 times the size
of the cell it borders, scaled onto the seeded curve, because crossings are
pinned and a seeded length would be permanent).

### Cell sizes

Cells need not all be the same size. A cell's **size** is the length of its
sides in edge lengths (`WeaveGraph.setPolygonSize`, default 1, saved in the
document's graph only when it is not 1). Every edge borders exactly one
polygon and one weave triangle, so the cells' sizes fix the length of every
span; an edge with no polygon yet (it leads to an apex) is 1. A weave
triangle between cells of different sizes simply has unequal sides.

- The strip model carries the sizes (`model.spanSize`, edge key to size).
  `planStrip` compares each carried-over span's material with what it
  should now be: if they differ, the span keeps its curve but is given the
  new amount of material spread evenly along it, like new material laid on
  a seeded curve. So a resize is just `rebuildStrips` after changing the
  size, crossings stay where they are at first, and easing lets the
  physics push the extra length out (or pull it in).
- Undo, redo, file open and Flip need nothing special: they go through the
  same rebuild, and the sizes travel in the graph.
- Grow and Shrink modes put a marker in every cell; one click is 10%
  (`RESIZE_STEP`), within 50% to 250%. Measured headless: a hexagon grown
  30% in a flat patch has sides 1.26 long as the crow flies (the spans
  curl, the patch buckles 0.7 out of plane), stretch stays under 0.4%, no
  crossing flips, and shrinking back to 1 returns the flat patch.
- A new cell always starts at size 1, whatever its neighbours are.

### Strip frame terminology (use these terms)

At any point on a strip's centerline: **X** is the width direction, **Z**
the thickness direction, **Y** along the strip. **Curl** is bending around X
(out of the flat strip's plane; the paper-like bend, allowed). **Swerve** is
bending around Z (within the strip's own plane, like a road; never wanted).
**Twist** is rotation around Y (slight twist allowed). Where two strips
cross, their Z axes must align.

## Strip mechanics (rapierWeave.js, Rapier)

The hand-written XPBD solver (`solver.js`) and the older graph-vertex force
model (`physics.js`) were abandoned and deleted in favour of the Rapier
engine (`@dimforge/rapier3d-compat`, pinned at 0.21.0: loaded from unpkg via
the import map in the browser, a dev dependency for Node tests).
`triaxial-weave-solver-design.md` records the XPBD history and why it never
produced a pentagon dome.

- Each StripState segment is a rigid plate (no colliders, so no
  self-contact yet; mass from `setAdditionalMassProperties`). Plate frame =
  strip frame (X width, Y along, Z thickness).
- Neighbouring plates: one generic joint locking translation and rotation
  about Z (no stretch, no swerve). Curl (X) and twist (Y) get joint *motors*
  with target angle 0, which is how Rapier gives a joint axis a spring.
  The JS wrapper in 0.21 returns every joint as a plain generic joint with no
  motor methods, so they are configured through
  `world.impulseJoints.raw.jointConfigureMotorPosition`; recheck this on any
  Rapier upgrade.
- Crossings are pinned (no sliding): a revolute joint between points on the
  two plates' faces, offset thickness/2 along Z toward each other per
  `contactSign`, about both plates' Z axes, so over/under can't flip and the
  Z axes stay aligned.
- Every frame, plate poses are written back into StripState (`readBack`),
  so everything downstream is unchanged. Every edit disposes the world
  and builds a new one from the reconciled state. Strip width and
  thickness reach the physics only on that rebuild.
- **Easing** (`advanceEase`, `easeFrames` = 30): a reconciled state breaks
  the hard constraints wherever material is new, because a new span is one
  unit of material laid along a seeded curve that is rarely a unit long
  (up to 2 for a joinEdge) and that swerves. Closing those gaps in one step
  kicked the neighbourhood into crumpled, twisted shapes that never
  relaxed. So the world starts exactly as the state has it (each plate as
  long as its segment, each strip joint resting at its seeded swerve) and
  both are eased to their true values over the first `easeFrames` steps.
  While easing, plates are not all `h` long: `weave.halfLen` has the
  current lengths, and `readBack` uses it.
- **Twist is ten times stiffer than curl** at the same slider setting
  (`TWIST_OVER_CURL`). With the two equal the solver shares curvature
  evenly between them and spans settle visibly twisted; a ribbon should
  curl instead. Higher ratios twist less still but push the error into the
  strip joints and the swerve lock.
- Measured defaults (Node, 10 placements including one pentagon, about
  480 nodes, about 2 ms per frame): curl and twist stiffness 1, the top of
  the slider (curl stiffness 10^4, twist 10^5; the slider spans two decades
  because softer strips crumple between crossings and anything stiffer
  changes little but stretches the joints), damping 0.1 (0.5 and above
  settles too slowly to see), 8 solver iterations, sleeping off (it could
  freeze a mesh that is still relaxing).
- Twist to expect (degrees between neighbouring plates, `nodeSpacing`
  apart): one pentagon on the seed peaks at 15 while the dome pops up and
  rests at 4, with the worst whole span twisted 11. Over 24 random
  10-placement sessions (hexagons, pentagons, heptagons, a few squares)
  the peak has median 22 and maximum 32. Before easing, the new seeding
  and the stiffer twist, the same sessions peaked at 102 (median) and 22 of
  the 24 came to rest crumpled (a span twisted more than 45°, or a 45° curl
  kink between two plates); now 2 do.

**Rendering is on demand** (`frame`/`wake` in `main.js`): physics steps
until no node moves more than `10^settleLog10` (default 1e-4) for 30
frames, then pauses until `unsettle()`; after that, frames run only for
camera motion (TrackballControls `change`, which also carries its
momentum) or `wake()`. Plate velocities can't serve as the settle test:
they keep a ~0.04 floor of solver jitter. Anything new that changes the
view must call `wake()`; anything that can move the weave, `unsettle()`.
Because a paused app draws nothing, `redraw()` also runs when the WebGL
context is restored and when the page is shown, focused or pointed at
again, and the renderer keeps its drawing buffer: without these a lost
context left the canvas blank (no ribbons, no targets) until the next
click (reproduced in Chrome with `WEBGL_lose_context`).

Opening `index.html` as a `file://` page does not work in Safari or Chrome:
the browser refuses to load `main.js` as a module ("Origin null is not
allowed by Access-Control-Allow-Origin"), leaving the app shell with an
empty canvas. Serve the folder instead.

Use `serve.py` rather than `python3 -m http.server`: it sends
`Cache-Control: no-store`. A plain static server leaves freshness to the
browser, which then keeps modules that had not changed for days while
refetching the ones edited today, and the app runs a mix of versions. Seen
twice: a new `main.js` with an older `index.html` lost the custom menu, and
a new `main.js` with older `weaveGraph.js`, `strips.js` and `stripState.js`
showed the Grow and Shrink buttons but no markers, with no error.

### Punch (stripState.js `punchStripState`)

A cell that is not a hexagon makes the weave curl, and both directions are
stable: which one it takes is decided by whatever broke the symmetry when
the cell went in (seeding jitter, the over/under offsets). Two pentagons
placed one after the other can curl opposite ways, which is rarely what the
user wants. Punch mode puts a marker in every non-hexagon cell; clicking it
mirrors the weave around that cell so it curls the other way.

- The mirror is geometric, not a force: every node within `punchRadius` of
  the cell's middle is reflected through the best-fit plane of the rim (the
  nodes between 0.6 and 1 radius), fully within half the radius and fading
  to nothing at the radius. Width vectors are reflected with their
  segments. Material coordinates and the crossing table don't change, so
  `main.js` only rebuilds the Rapier world, and easing absorbs the
  stretched segments in the fade zone. A weave that fits inside the radius
  is mirrored whole.
- Mirroring swaps the two passes at each crossing; the crossing joints,
  which take over/under from `contactSign`, put them back (one thickness)
  on the rebuild. Measured: no crossing ends up flipped.
- The radius matters (`punchRadius`, default 3 edge lengths, a slider). At
  1.5 a punched pentagon pops back within 5 seconds; at 2.5 a cap of four
  pentagons still pops back; at 3 all seven test meshes (pentagon, square,
  heptagon, mixed) stayed punched for 40 seconds with stretch under 0.4%.
  A heptagon has no bump to turn over; its saddle swaps ups and downs.
- A punch is an edit with `exactPose`: it changes no topology, so undo and
  redo put every vertex back where the snapshot has it (other edits keep
  the current pose, see App shell).
- The mirror uses no face normals, so it is orientation-agnostic.

**Do not assume orientability when reasoning about face normals here** —
the user flagged early that the eventual mesh editor should support
non-orientable constructions (e.g. a Klein-bottle-style embedding), so two
adjacent, coplanar polygons' normals cannot be assumed to point the same
way. The crossing joints use only each crossing's own local geometry, and a
closed strip whose width vector comes back flipped across its seam gets a
half-twisted closing joint. Keep any future term orientation-agnostic too.
