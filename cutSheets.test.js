// Tests for cutSheets.js: the cut list, the packing onto sheets, and the
// files (SVG cut file, PDF map).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { WeaveGraph } from "./weaveGraph.js";
import { buildStripModel } from "./strips.js";
import { cutList, groupCutList, layoutSheets, sheetSVG, mapPDF, cuttingLengthMM, modelWidths, maxWidthMM, DEFAULT_CUT_SETTINGS } from "./cutSheets.js";

// A hexagon with six round it, and a ring of six more round those.
function flowers(rings = 2) {
  const g = new WeaveGraph();
  g.seedPolygon(6);
  for (let r = 0; r < rings; r++) {
    for (let i = 0; i < 40; i++) {
      const targets = g.placementTargets();
      if (!targets.length || g.polygons.size >= [7, 19][r]) break;
      g.placePolygon(targets[0], 6);
    }
  }
  return g;
}

// Strips of chosen lengths, as cutList gives them.
const listOf = (spans) => spans.map((n, index) => ({ index, spans: n, units: n, closed: false }));

const inside = (sheet, settings, [x, y]) => {
  const S = settings.sheetIn * 25.4;
  const M = settings.marginIn * 25.4;
  return x >= M - 1e-6 && x <= S - M + 1e-6 && y >= M - 1e-6 && y <= S - M + 1e-6;
};

// whether two convex quadrilaterals overlap with more than an edge in common
function overlap(p, q) {
  for (const poly of [p, q]) {
    for (let i = 0; i < 4; i++) {
      const [a, b] = [poly[i], poly[(i + 1) % 4]];
      const axis = [b[1] - a[1], a[0] - b[0]];
      const pa = p.map(([x, y]) => x * axis[0] + y * axis[1]);
      const qa = q.map(([x, y]) => x * axis[0] + y * axis[1]);
      if (Math.max(...pa) <= Math.min(...qa) + 1e-3 || Math.max(...qa) <= Math.min(...pa) + 1e-3) return false;
    }
  }
  return true;
}

function checkLayout(list, settings) {
  const layout = layoutSheets(list, settings);
  const pieces = layout.sheets.flatMap((s) => s.pieces);
  // every strip is there once (spares aside), at its cut length
  const want = groupCutList(list, settings).map((g) => `${g.spans}:${g.count}`).sort();
  const got = new Map();
  for (const p of pieces.filter((p) => !p.spare)) got.set(p.spans, (got.get(p.spans) || 0) + 1);
  assert.deepEqual([...got].map(([s, n]) => `${s}:${n}`).sort(), want);
  for (const sheet of layout.sheets) {
    for (const p of sheet.pieces) {
      for (const corner of p.corners) assert.ok(inside(sheet, settings, corner), "inside the margin");
      const side = Math.hypot(p.corners[1][0] - p.corners[0][0], p.corners[1][1] - p.corners[0][1]);
      const across = Math.hypot(p.corners[3][0] - p.corners[0][0], p.corners[3][1] - p.corners[0][1]);
      assert.ok(Math.abs(side - p.cutMM) < 1e-6, "cut length");
      assert.ok(Math.abs(across - settings.widthMM) < 1e-6, "width");
    }
    for (let i = 0; i < sheet.pieces.length; i++) {
      for (let j = i + 1; j < sheet.pieces.length; j++) {
        assert.ok(!overlap(sheet.pieces[i].corners, sheet.pieces[j].corners), "no two pieces overlap");
      }
    }
    for (const [x1, y1, x2, y2] of sheet.segments) {
      assert.ok(inside(sheet, settings, [x1, y1]) && inside(sheet, settings, [x2, y2]), "cut lines inside the margin");
    }
  }
  return layout;
}

describe("cut list", () => {
  test("one entry per strip, spans counted, resized spans at their size", () => {
    const g = flowers(1);
    const model = buildStripModel(g);
    const list = cutList(model);
    assert.equal(list.length, model.strips.length);
    for (const s of list) assert.equal(s.units, s.spans);
    const cell = [...g.polygons.values()][0];
    assert.ok(g.setPolygonSize(cell.id, 1.2));
    const resized = cutList(buildStripModel(g));
    assert.ok(resized.some((s) => s.units > s.spans + 1e-9), "a strip along the grown cell is longer");
    const total = (l) => l.reduce((sum, s) => sum + s.units, 0);
    assert.ok(Math.abs(total(resized) - total(list) - 0.2 * cell.verts.length) < 1e-9, "each side of the cell is a span of one strip, 0.2 longer");
  });

  test("grouped by length, longest first, with the cut length", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 12, endMM: 10 };
    const groups = groupCutList(listOf([5, 3, 5, 7, 3, 5]), settings);
    assert.deepEqual(groups.map((g) => [g.spans, g.count, g.cutMM]), [[7, 1, 104], [5, 3, 80], [3, 2, 56]]);
  });
});

describe("sheets", () => {
  test("short strips go on straight rows, side by side and end to end", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 12, widthMM: 4, endMM: 10 };
    const layout = checkLayout(listOf(Array(60).fill(5)), settings);
    assert.equal(layout.sheets.length, 1);
    assert.equal(layout.sheets[0].kind, "straight");
    // 80 mm strips, 3 to a 292 mm row: 20 rows
    const rows = new Set(layout.sheets[0].pieces.map((p) => p.corners[0][1].toFixed(3)));
    assert.equal(rows.size, 20);
  });

  test("strips longer than the sheet's side go diagonally", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 30.6, widthMM: 10, endMM: 10 };
    const layout = checkLayout(listOf([...Array(12).fill(10), ...Array(12).fill(6), ...Array(12).fill(5)]), settings);
    assert.equal(layout.sheets[0].kind, "diagonal");
    assert.equal(layout.sheets.length, 2);
    assert.deepEqual(layout.tooLong, []);
  });

  test("strips longer than the diagonal are reported, not placed", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 50, widthMM: 10, endMM: 10 };
    const layout = layoutSheets(listOf([3, 12]), settings);
    assert.equal(layout.tooLong.length, 1);
    assert.equal(layout.tooLong[0].spans, 12);
    assert.equal(layout.sheets.flatMap((s) => s.pieces).length, 1);
  });

  test("shared edges are cut once: the cut lines are much shorter than every outline", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 12, widthMM: 4, endMM: 10 };
    const layout = checkLayout(listOf(Array(40).fill(16)), settings);
    const outlines = layout.sheets.flatMap((s) => s.pieces).reduce((sum, p) => sum + 2 * (p.cutMM + settings.widthMM), 0);
    const cut = layout.sheets.reduce((sum, s) => sum + cuttingLengthMM(s), 0);
    assert.ok(cut < 0.6 * outlines, `${cut} against ${outlines}`);
    // no cut line overlaps another along the same line
    for (const sheet of layout.sheets) {
      const keyed = new Map();
      for (const [x1, y1, x2, y2] of sheet.segments) {
        const horizontal = Math.abs(y1 - y2) < 1e-6;
        const key = horizontal ? `h${y1.toFixed(3)}` : `v${x1.toFixed(3)}`;
        const [a, b] = horizontal ? [Math.min(x1, x2), Math.max(x1, x2)] : [Math.min(y1, y2), Math.max(y1, y2)];
        for (const [c, d] of keyed.get(key) || []) assert.ok(b <= c + 1e-6 || d <= a + 1e-6, "merged lines do not overlap");
        keyed.set(key, [...(keyed.get(key) || []), [a, b]]);
      }
    }
  });

  test("holes: two per strip, the woven length apart", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 30.6, widthMM: 10, endMM: 10, holes: true };
    const layout = checkLayout(listOf([10, 6, 5, 5]), settings);
    const pieces = layout.sheets.flatMap((s) => s.pieces);
    const holes = layout.sheets.flatMap((s) => s.holes);
    assert.equal(holes.length, 2 * pieces.length);
    for (const sheet of layout.sheets) {
      sheet.pieces.forEach((p, i) => {
        const [a, b] = [sheet.holes[2 * i], sheet.holes[2 * i + 1]];
        assert.ok(Math.abs(Math.hypot(b[0] - a[0], b[1] - a[1]) - p.spans * settings.spanMM) < 1e-6);
      });
    }
  });

  test("spares fill the room left, at lengths the design uses", () => {
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 30.6, widthMM: 10, endMM: 10, spares: true };
    const list = listOf([...Array(12).fill(10), ...Array(12).fill(6), ...Array(12).fill(5)]);
    const layout = checkLayout(list, settings);
    const spares = layout.sheets.flatMap((s) => s.pieces).filter((p) => p.spare);
    assert.ok(spares.length > 0);
    assert.ok(spares.every((p) => [10, 6, 5].includes(p.spans)));
    const without = layoutSheets(list, { ...settings, spares: false });
    assert.equal(layout.sheets.length, without.sheets.length, "spares never take a sheet of their own");
  });

  test("a real design packs and stays sane", () => {
    const g = flowers(2);
    const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 15, widthMM: 5, endMM: 8, holes: true, spares: true };
    checkLayout(cutList(buildStripModel(g)), settings);
  });
});

describe("files", () => {
  const settings = { ...DEFAULT_CUT_SETTINGS, spanMM: 30.6, widthMM: 10, endMM: 10, holes: true, holeMM: 3 };
  const layout = layoutSheets(listOf([10, 10, 6, 5]), settings);

  test("the cut file is full size, lines and holes only", () => {
    const svg = sheetSVG(layout.sheets[0], settings);
    assert.match(svg, /^<svg [^>]*width="12in" height="12in" viewBox="0 0 304\.8 304\.8"/);
    assert.equal((svg.match(/<path /g) || []).length, layout.sheets[0].segments.length);
    assert.equal((svg.match(/<circle /g) || []).length, layout.sheets[0].holes.length);
    assert.doesNotMatch(svg, /<text/);
  });

  test("the map is a PDF with one full-size page per sheet and a label per piece", () => {
    const pdf = mapPDF(layout.sheets, settings, "Test");
    assert.ok(pdf.startsWith("%PDF-1.4\n"));
    assert.ok(pdf.trimEnd().endsWith("%%EOF"));
    assert.match(pdf, /\/Count 1 /);
    assert.match(pdf, /\/MediaBox \[0 0 864\.00 864\.00\]/);
    assert.equal((pdf.match(/ Tj ET/g) || []).length, layout.sheets[0].pieces.length + 1);
    // the cross-reference table points at each object
    const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
    assert.equal(pdf.slice(xref, xref + 4), "xref");
    const offsets = [...pdf.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    offsets.forEach((at, i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj`, at), `object ${i + 1}`));
    // each content stream's declared length is right
    for (const m of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
      const start = m.index + m[0].length;
      assert.equal(pdf.slice(start + Number(m[1]), start + Number(m[1]) + 10), "\nendstream");
    }
  });
});

describe("model size", () => {
  test("widths do not depend on how the model lies", () => {
    const box = [];
    for (const x of [0, 4]) for (const y of [0, 2]) for (const z of [0, 1]) box.push([x, y, z]);
    const turn = (p) => {
      const [c, s] = [Math.cos(0.7), Math.sin(0.7)];
      const [x, y, z] = [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
      return [x * Math.cos(1.1) - y * Math.sin(1.1), x * Math.sin(1.1) + y * Math.cos(1.1), z];
    };
    for (const pts of [box, box.map(turn)]) {
      const { widest, narrowest } = modelWidths(pts);
      // a box is widest along its long diagonal, narrowest across its thin side
      assert.ok(Math.abs(widest - Math.hypot(4, 2, 1)) < 0.01, `${widest}`);
      assert.ok(Math.abs(narrowest - 1) < 0.01, `${narrowest}`);
    }
  });

  test("the widest strip that lies flat is a span over root 3", () => {
    assert.ok(Math.abs(maxWidthMM(30.6) - 17.667) < 1e-3);
  });
});
