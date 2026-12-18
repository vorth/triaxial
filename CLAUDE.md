# triaxial — weave graph designer

A vanilla-JS, no-build-step Three.js app for designing "weave graphs": polygonal
cells joined vertex-to-vertex, with a triangle filling every gap between them.
Serve the directory with `python3 serve.py` and open http://localhost:8000.

Run tests with `npm test` (Node's built-in test runner; `npm install` first
for the one dev dependency, Rapier). Run it after any change to
`weaveGraph.js`, `strips.js`, `stripState.js`, `rapierWeave.js` or `quat.js`.

## App shell (design-app)

`index.html` wraps the app in the `<design-app>` web component
(https://github.com/vorth/design-app), loaded by absolute URL from GitHub
Pages (unpinned). It supplies the nav bar, menu, file New/Open/Save
(`.weave.json`), undo/redo and autosave (key `triaxial.weave`); the canvas
and toolbar sit in its default slot, help in `slot="info"`, solver tuning in
`slot="settings"` (tuning stays in its own localStorage, not the document).

Where the browser has no `showSaveFilePicker` (Safari, Firefox),
design-app saves by downloading under the document's current name without
asking, so Save as could not name a file. `main.js` supplies a small
`showSaveFilePicker` of its own for those browsers (a name dialog, then a
download under that name); browsers with the real one are untouched. It
can go if design-app gets a name prompt itself. The dialog is a `<dialog>`
of the page's own (`askFileName`, `.name-dialog` in `style.css`), not
`prompt()`, so that the download starts from a click (seen by the user
in Safari set to ask where each download goes: after a `prompt()` the
file was saved with no question about where, with the dialog Safari asks
again; automated tests of this ran only in headless Chrome). In these
browsers every save is a download: plain Save cannot write back to the
file, it downloads again under the same name, and whether the browser then
asks where to put it is the browser's own setting. Only Chrome and Edge
save in place.

design-app asks "Discard unsaved changes?" before New and Open with
`confirm()`, which is the browser's alert. It awaits the answer, so
`main.js` replaces `globalThis.confirm` with `askConfirm`, a `.name-dialog`
returning a promise (Cancel focused, Discard primary). Nothing else in the
app calls `confirm()`; it can go if design-app gets a dialog of its own.

Document = `{ version: 1, graph: WeaveGraph.toJSON(), sigma, positions }`,
positions being every graph vertex's `crossingPosition` (the graph's
polygons carry a `size` when a cell has been resized; the graph has
`boundary`, its first boundary loop, and also `boundaries`, all of them,
only when there is more than one, so files without joins read as before).
Every edit goes through `applyEdit` in `main.js`, or `recordEdit` when the
edit took time and the "before" document was taken earlier (a join):
undo/redo restore whole-document snapshots rather than calling `deleteAt`. A restore carries surviving strips over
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

A design starts from one polygon of any size (`seedPolygon(n)`; New asks for
3 to 8 sides, the same sizes as the toolbar, with a dialog of the page's own,
`askStartPolygon` in `main.js`, and Escape gives a hexagon, as does the first
launch). Starting over is New, not an undoable edit: design-app then confirms
discarding unsaved work, resets the file name, clears undo and the autosave
draft. design-app has already discarded the old document when it sends
`app-new`, so the dialog has no Cancel. With that and
the closing placement the app can build closed polyhedral weaves: triangle,
three squares, triangle is the triangular prism, the smallest design that is
a single strip (18 spans through 9 crossings, each crossed twice).

### Look

Colours were tuned for a calmer, paper-craft look (the user asked for it to
be "more artistic and easy for human eyes"):
- Strips take colours from `STRIP_PALETTE` in `strips.js`: twelve muted
  sRGB colours (terracotta, teal, ochre, ...) ordered so consecutive colour
  indices contrast; past twelve it cycles a shade lighter, then darker.
  `stripColorRGB` converts to linear, since vertex colours are linear.
- The canvas is transparent (`alpha: true`, `scene.background = null`)
  over a radial gradient on `#viewport` in `style.css`.
- Light is a warm/cool hemisphere light plus some ambient (without it the
  faces turned away went near black), a warm key light (`dirLight`) and a
  cool fill; ACES filmic tone mapping at exposure 1.15; strips matte
  (roughness 0.78).
- Markers are smaller, slightly see-through pearls (`marker()` in
  `main.js`), each mode's hue toned to sit with the palette. The Delete
  marker glows pale red so it stands apart from the coral strips. The Join
  pair colours still follow `JOIN_PAIR_COLOR_NAMES`.

### Stats box

`showStats()` in `main.js` (called at the end of `rebuildStrips`, so after
every edit, undo, redo and file open) fills `#stats`, lower left: cells by
number of sides, strips by number of spans (`edgeKeys.length`; closed
strips marked "loop"), the total spans, free strip ends and, when there is
more than one, pieces. Spans count edges, not length: a resized cell's
edges are longer or shorter than 1. The user asked for it to make cut lists
(strip length = spans x edge length + an allowance at each end) and to
spot broken symmetry: a design meant to be three-fold symmetric showed
11, 12, 1, 1, 11 strips of 5, 6, 7, 8, 10 spans where a closing hexagon had
been joined one end over on one of its three octagons.

### Cut sheets (cutSheets.js)

Menu > "Cut sheets..." opens a dialog (`openCutSheets` in `main.js`) that
turns the strips into pieces to cut from card. Settings (span length in
mm, or "fit widest to" in inches; strip width; extra at each end; holes
and their diameter; square sheet size and margin; spares) persist in
localStorage `triaxial.cutSheets`, not the document. Run `node --test
cutSheets.test.js` after changing `cutSheets.js`.
- `cutList(model)`: per strip, spans and `units` (sum of `spanSize`, so a
  resized cell's spans count at their size). Cut length = units x span
  length + 2 x end allowance.
- `layoutSheets`: first fit, longest first. Strips lie side by side and
  end to end with no gap, so each shared edge is a single cut; cut lines
  are merged per sheet. A sheet whose first strip is longer than the
  usable side (sheet minus 2 margins) is laid out with every row parallel
  to the diagonal; strips longer than the diagonal are reported, not
  placed. Spares fill leftover row space at the design's own lengths and
  never open a sheet.
- Holes sit one end allowance in from each end, so hole to hole is the
  woven length: pinning two strip ends together through their holes puts
  their crossing exactly where the design has it (the user fastens with
  brads instead of glue for precision).
- Files: `sheetSVG` (full size, `width="12in"`, lines and circles only, for
  Cricut Design Space and the like; open paths are fine there) and
  `mapPDF`, a PDF written by hand (Helvetica, one page per sheet, each
  piece outlined and labelled, spares in blue): no library, so no CDN
  dependency. Each download starts from its own button click.
- Model size is shown as narrowest to widest width over all directions
  (`modelWidths`: 1000 sampled directions, then a local search), so it
  does not depend on how the model happens to lie.

### Deleting a cell

Delete mode shows a marker in every cell; a click removes that cell,
whatever was built on it (`removePolygon(polygonId)`). Faces only go, none
is changed:
- the polygon goes;
- a weave triangle goes with it if the cell was the only polygon it
  touched (the triangles on the cell's free sides). A triangle that still
  borders another cell stays, and its side that faced the cell is boundary;
- a vertex left with no face goes.

In strip terms: the spans only that cell needed are taken out, and no strip
is cut anywhere else. Any cell can go: one in the middle leaves a hole with
a loop of its own (a cell of the same size closes it again), and a piece
may fall in two. Only the last cell of the design cannot be deleted.

**A corner can be left as two triangles tip to tip**, one vertex on the
boundary twice, with two strips still crossing there: exactly what
`joinApexes` makes of two strip ends. It happens where the cell was placed
by fusing two ends, where it sat on a join, and where its two neighbours
round an empty site are all that is left at that corner (the middle of
three cells in a bend: the outer two stay tied at the corner on the inside
of the bend). Splitting such a corner into two free ends was tried and
dropped: it leaves four strip ends lying exactly on each other, tails and
all, and strips that collide jam there (measured with strip-to-strip
contact switched on: 1.2 to 1.7% stretch that never relaxed, plates left
cut through). There is no tool that takes such a
corner apart; deleting one of the two cells whose triangles meet there
does.

**Boundary loops are traced afresh** after a removal
(`_retraceBoundaries`): boundary edges are the triangle sides no polygon
shares; at a vertex with four of them the pass the old loops made is kept
and the other two edges make the new pass. **Loops have a direction that
matters** (left and right of a nesting site, the ring order of a join),
and all the loops of one piece must run the same way round the surface or
a join between two of them comes out twisted. Nothing in the faces records
that: neither triangles nor polygons list their vertices in a dependable
order (measured on fresh builds and on saved documents; do not rely on
winding). So a retraced loop takes its direction from the old loop
wherever it keeps one of its edges, and the one loop that has none, the
hole left by a cell from the middle, gets it by walking the faces outward
from the cell to the nearest existing boundary (`_holeRunsWithCell`). The
tests check this with `loopsAgree`.

`removePolygon` drops the placement records of every cell: they describe a
history the mesh no longer has.

`deleteAt(vertex)` is the older deletion, still in `weaveGraph.js` with its
tests but no longer used by the app: the exact structural inverse of
whichever case placed a polygon, gated on the polygon still being a "leaf"
(`childCount === 0`: nothing has been placed on any vertex it created
since). It was all Delete mode had, while the mode highlighted every cell
on the boundary: on a 99-cell document 61 cells were highlighted and 15
could be deleted, in an order only the build history knew. For a leaf
`removePolygon` gives the same mesh as `deleteAt`, except that `deleteAt`
takes the two ends of a fuse apart again.

### Several boundaries

`graph.boundaries` is a list of loops (`graph.boundary` is the first, or
`[]`; `isClosed()` means none). A new design has one; joining strip ends
(below) can split a loop in two or merge two into one, and closing a loop
removes it. Everything about placement is per loop: a nesting site lies on
one loop, `apexCount(loopIndex)` counts one loop's apexes (all loops
without an argument), `closingSize(v)` is the closing polygon of the loop
`v` is on (without an argument, of the first closable loop), and a loop
with no apex closes with its own `k`-gon while other loops stay open.
`placementTargets()` lists the nesting vertices of loops with two or more
apexes plus every vertex of a closable loop.

A vertex can be on the boundary twice: a **pinch**, the result of a join
with nothing closed around it. It has 2 faces (two weave triangles, tip to
tip) and a gap on both sides. It is an ordinary crossing for the strips
(`degree4VertexNeighbors()` takes each gap's two loop neighbours as
consecutive in the ring), but `nestingSiteAt` returns null for it, it is
not a click target, a site containing one refuses placement, and a loop
through one is not closable. So face counts are: 1 apex, 2 pinch, 3
nesting vertex, 4 interior.

### Loose pieces

A design need not be in one piece. `addPiece(n)` adds another n-gon cell
with its triangles and its own boundary loop, attached to nothing
(`seedPolygon` is `reset` plus `addPiece`); `pieces()` maps every vertex to
the number of the piece it is in. A loose piece is grown like the first
(placement is per loop already), is deleted cell by cell like any other
(its last cell too, as long as the design has another), and becomes part
of another piece when an end of one is
joined to an end of the other: `joinApexes` merges the two loops. In the
app: in place mode, a click on the background that hits no marker puts
the selected polygon there as a loose piece (`addLoosePieceAt`), at the
depth of the design's middle, facing the camera, but only where it is
clear of the design: its outline, out to its strip ends plus a margin
(`LOOSE_PIECE_MARGIN`), must not meet the convex outline of any existing
piece as projected on screen (so a click in the hole of a ring does
nothing). Outlines apart on screen cannot meet in space. This replaced
the menu's "Add a loose ..." commands.

This is how to add a cap, or anything else that would have to be bent a
long way round to reach: build it loose, then join it on (see
`bringPieces` under Join). It was the user's suggestion, after pulling a
flap 15 edge lengths over failed every way tried.

### Joining strip ends (`joinApexes`)

`joinApexes(pairs, checkOnly)` welds each pair of apexes into one vertex,
all pairs at once, or changes nothing and returns `{ error }` (the message
is shown to the user). Each weld merges two apex triangles' tips; the ring
at the new vertex is `a, b, c, d` where one loop ran `a, u, b` and the
other `c, w, d`, so each strip that ended at `u` runs straight on into the
strip that ended at `w` on the same side (`prev` to `prev`, `next` to
`next`). That is the untwisted join, the only one so far; the other
pairing (`prev` to `next`) would be the half-twisted join.

- Two apexes on the same loop: the loop splits in two, both through the
  new vertex. On different loops: the two loops merge into one, through the
  new vertex twice. Either way the new vertex starts as a pinch.
- Refused: an apex used twice, a vertex that is not an apex, two apexes
  whose triangles share a corner (their four neighbours must be distinct;
  that case is what a fuse placement is for), and any batch leaving a loop
  of fewer than 3 vertices.
- Afterwards every loop through a joined vertex that has no apex, no
  repeated vertex and 3 to `MAX_AUTO_CLOSE` (8) vertices is closed with its
  polygon (`polygonIds` in the result; recorded as `close`; deleting it
  leaves the join joined and the ring open to be closed again). This is
  what makes a seam: join the ends
  either side of a notch and the cell between them is closed; join two
  neighbouring pairs across a gap and the hexagon between them is closed,
  so each joined vertex ends up as an ordinary nesting vertex.
- The polygons that created the joined apexes get `childCount` bumped, so
  they are no longer deletable. Delete never undoes a weld; undo does.
- `apexNeighbors(v)` gives an apex's two loop neighbours, `apexVertices()`
  every strip end.

Checked by fuzzing placements, joins and deletions at random (five seeds,
3000 designs each, about 4000 joins per seed, plus a smaller copy in
`weaveGraph.test.js`): every edge borders one triangle and at most one
polygon, the open edges are exactly the loop edges, face counts match the
table above, no crossing is irregular, open strips equal apexes, and JSON
round trips.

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
pinned and a seeded length would be permanent). After a join the vertex
ids at the weld have changed, so `reconcileStripState` takes `formerIds`
(kept id to the ids merged into it) and looks spans up under the old ids
too: both halves of each joined strip carry over as they are.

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

The UI calls this tool **Flip** (button, hint, undo label, help, the Flip
Radius slider); the code keeps the name punch.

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

### Join (main.js join mode, `joinTies`, `joinGuides`, `startPull`)

The user picks pairs of strip ends, then joins them all at once: the
physics brings every pair together while the rest of the weave relaxes
around them, and only when all have met does the graph change.

- **Ties.** A join makes each strip ending at one apex continue into a
  strip ending at the other, so each such pair of strips has to lie on one
  line, end over end. `joinTies` (stripState.js) returns three ties per
  pair of strips, at the crossing and 0.25 either side of it (under the 0.3
  a strip runs past its end apex): six per pair of ends. A tie becomes a
  Rapier rope joint, a limit on distance, shortened to one thickness.
- **Ropes alone tangle the weave** (this was the first version). They say
  how far apart, not which way round, and the ends move faster than a bend
  travels through the weave. Measured: a row of 16 hexagons arrived with
  two full twists in it (its rims linked twice); a 12 x 4 sheet folded into
  a figure of eight with strips through each other; a row of 10 passed
  through itself about 50 times on the way.
- **Guides** (`joinGuides` in stripState.js, long comment there) say which
  way round. Walk from the tip of u through the weave and out through the
  tip of w, carrying a frame (heading, surface normal). After the join that
  walk is a closed loop and the frame has made one full turn; today it has
  made `theta` of it (followed as a quaternion, since rotations a full turn
  apart look alike: 0 for a flat row, 180 degrees for the two ends either
  side of a notch that will close on a triangle, 240 for a square). The
  pull makes the rest, one of two ways:
  - *swing shut* (150 degrees or more made already, and the way no more
    than 8 crossings long): carry on about the same axis. Two ends either
    side of a notch.
  - *roll* (otherwise, and only if the way is a flat sheet: no crossing on
    it leaning more than 30 degrees from u's normal or rising more than
    0.15 of the distance out of u's plane): a full turn about the axis in
    the surface, across
    the line from u to w, less whatever is already made about that axis.
    Turn in the surface's own plane (two ends that do not face each other)
    is left to the ropes: a weave cannot turn in its plane. All rolling
    pairs of one join go the same way round (the way they already lean, if
    they do), and pairs whose axes are within 45 degrees share their mean
    axis; each pair's own is across its own line and good to a degree, and
    a degree is half an edge at the far end of a long sheet.
- **How a guide is enforced** (`startPull`, `advancePull` in
  rapierWeave.js): a fixed joint between one strip's end plate at u and the
  plate it must meet at w, re-created every step with new frames, taking
  the w plate (seen from the u plate) through its turn at a steady rate
  while the line between them turns at half that rate and shortens as the
  chord of an evenly rolled arc does. It stops 0.4 short and the ropes
  finish (60 frames), because the guide knows the ends only as rigid
  frames.
- **Stations.** A roll that starts flat (under 0.5 rad made) is the rolling
  of a flat sheet, which says where every point goes, so every third
  crossing along the way from u to w is held too, each tied to the one
  before it, plus w tied to u. Without stations a long row rolls up from
  both ends into two tall arms on a flat middle and the arms flop over
  (row of 16: folded into a figure of eight). Tied all to u's plate the
  solver could not satisfy them (errors over an edge length); a chain it
  can, and the direct u to w tie keeps the chain's errors from adding up.
- **Pacing.** The pull's clock runs at full speed only while the sharpest
  bend between neighbouring plates is under a limit (what the weave started
  with, plus the turn shared evenly along the way, plus 12 degrees), slows
  above it and all but stops 15 degrees beyond. So `pullProgress` reports
  the clock, not steps taken, and a pull takes as long as the weave needs:
  about 9 s for a row of 6, 12 s for a row of 10, 22 s for a row of 16 or a
  12 x 4 sheet. Raising the damping does not help (slower, no cleaner).
- **Damping drops to 0.02 during a pull** and comes back in `endPull`
  (`setWeaveParams` leaves damping alone meanwhile). The usual damping is
  a drag against the world and holds the middle of a sheet back.
- **Loose pieces are brought, not pulled** (`bringPieces` in
  stripState.js, called by `startJoin` before anything else). When the two
  ends of a pair are on different pieces, the smaller piece (the newer, if
  equal) is moved rigidly, all its nodes at once like a punch, to where
  its paired ends meet their partners: the least-squares fit (Horn's
  quaternion method) taking, for each pair, the end, a point along its
  triangle's normal and a point along its tip to the partner's end, normal
  and reversed tip. One pair places a piece exactly; three seat a cap
  whose ends are closer together than the ends they go to evenly between
  them, and the ropes close the rest. Only the world is rebuilt. Such
  pairs get no guide (no way through the weave between them) and are never
  "crossed". Measured on the user's model: a loose flower of 7 hexagons
  paired by three ends to ends of three octagons 9.5 to 10.7 apart was
  set down with gaps of 1.6 to 2.6, joined in 201 frames, and settled with
  curl 25, twist 18 (22 and 9 before), nothing flipped.
- **Weld.** `main.js` (`advanceJoin`) finishes when the ropes are fully in
  and the widest gap is under 2.5 thicknesses: `endPull`, `joinApexes`,
  `rebuildStrips` with `formerIds`. No crossing moves more than 0.1 at the
  weld. If the gap is still wider 240 frames after the ropes are in, or the
  user presses Escape, the document from before the pull is restored with
  `exactPose` and nothing is changed. The edit is recorded with that
  earlier document as its "before", with `exactPose`, so undo puts the
  sheet back flat rather than leaving it rolled up with its seam cut.
- **Measured with guides** (Node, settled 1200 frames after the weld; curl
  and twist are the largest angle between neighbouring plates; "through" is
  how many times a strip's edge passes through another strip's surface):
  row of 6 into a ring: curl 17, twist 8, through 0.
  row of 10: curl 10, twist 5, through 0 (ropes only: 24, 13, 2).
  row of 16: curl 7, twist 3, through 0, rims not linked (ropes only: curl
  82, through 24, rims linked twice).
  8 x 3 sheet end to end: curl 12, twist 5, through 0.
  12 x 4 sheet along a slanting seam of 5 pairs: curl 10, twist 5, through
  0 (ropes only: curl 40, through 21).
  One pair of a seam only, then the next: both fine; the second is a swing.
  Five notches of a pentagon dome at once (closing squares): through 0.
  Row of 3 into a ring of 4: curl 41, through 13. Too tight to weave, as is
  six triangles round a flower of seven hexagons; the app lets the user.
- **Crossed pairs.** `graph.crossedPairs(pairs)` finds pairs on one loop
  that interleave. They are nearly always a seam matched the wrong way
  round, and the weave has to pass through itself to join them (strips
  have no colliders, so it does). Join mode warns once, naming the pairs
  by colour, and a second Join now goes ahead: crossed pairs are also how
  a handle is made.
- Join mode state (`joinPairs`, `joinPick`, `joining`, `joinWarned`) is
  not part of the document. Pairs survive a mode change and are dropped
  when either end stops being an apex. While a pull runs, clicks and mode
  changes are ignored; a world rebuilt under it (new document, flip, strip
  width) ends it with nothing joined.
- **Everything else gets no guide** and is pulled by ropes alone, paced:
  ways through a weave in the round, flaps, and a walk that arrives at w
  on the other side of the surface from the one the join assumes. On a
  user's model (139 cells, hexagons and octagons, a surface in the round
  with a flat flap of 5 hexagons growing off one octagon) `theta` came out
  anywhere from 0 to 280 degrees for neighbouring choices of ends, and
  rigid guides built on it fought the weave until the pull stuck and
  wiggled. So: a guide that the weave will not follow (the clock crawling
  for 240 steps) is taken off and the ropes carry on, taking as long as
  the distance left needs; and main.js gives a join up after 90 seconds,
  restoring the design.
- **Not solved: a flap that has to be brought over.** On that model the
  flap has to swing about 180 degrees about its root to meet ends 15 edge
  lengths away. Ropes on its tip fold the tip over (sharpest bend 56 to 72
  degrees) and leave strips through each other. Tried, and not kept:
  - resting angles on the strip joints, to bend the weave toward itself
    (in `/tmp` only): the weave follows its resting shape far too slowly
    over any length. Asked for a half roll all at once, a row of 2
    hexagons was there in 150 steps, a row of 4 took 1200, a row of 10 was
    41% there after 1200, with stronger motors, force-based motors and 128
    solver iterations all making no difference. Bends travel slowly in
    this model; that is also why a pull at the ends folds the ends.
  - a rigid guide swinging the flap about its neck: two such guides on one
    flap tore it (15% stretch); one moved it a fifth of the way.
  - turning the flap's nodes about its neck directly, as Punch mirrors
    them: the neck is found well enough (slice the weave across the way
    from end to end, count the spans from slice to slice, take the first
    narrowing), but the crease has to be a clean line through every span of
    the neck and nothing else, or the fold tears (400% stretch measured).
    This is the one to finish: a Fold tool, the user picking the flap and
    the angle, would also be more use than a fold hidden inside Join.
- `quat.js` holds the quaternion helpers both files use.
- Not done yet: half-twisted joins (Moebius seams), which need the other
  ring order in `joinApexes` and guides that turn the strip over; and
  colliders, which would stop strips passing through each other at all.

**Do not assume orientability when reasoning about face normals here** —
the user flagged early that the eventual mesh editor should support
non-orientable constructions (e.g. a Klein-bottle-style embedding), so two
adjacent, coplanar polygons' normals cannot be assumed to point the same
way. The crossing joints use only each crossing's own local geometry, and a
closed strip whose width vector comes back flipped across its seam gets a
half-twisted closing joint. Keep any future term orientation-agnostic too.
