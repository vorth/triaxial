// Cut sheets: the design's strips as flat pieces to cut out of card.
//
// A strip is cut as a rectangle: its woven length (spans x span length, a
// resized cell's spans longer or shorter) plus an allowance at each end to
// fasten it. Optional holes sit at the ends of the woven length, one
// allowance in from each end, so two strip ends pinned through their holes
// cross exactly where the design has them cross.
//
// Strips are packed onto square sheets for a cutting machine. They lie side
// by side and end to end with nothing between them, so every shared edge is
// one cut; the cut file is those edges merged into straight lines. A sheet
// whose strips are all shorter than its usable side gets straight rows;
// otherwise every row runs parallel to its diagonal, which takes strips up
// to the diagonal's length. Packing is first fit, longest strip first.
//
// Everything here is plain data and strings, so it runs in Node for tests.

export const DEFAULT_CUT_SETTINGS = {
  spanMM: 20, // one span, crossing to crossing, in mm
  widthMM: 6, // strip width
  endMM: 10, // allowance at each end to glue or fasten
  holes: false, // a hole at each end of the woven length
  holeMM: 3, // hole diameter
  sheetIn: 12, // square sheet side
  marginIn: 0.25, // left uncut on every side (a cutting mat grips it)
  spares: false, // fill what is left of the sheets with spare strips
};

const IN = 25.4;

// The strips of a strip model: spans (edges crossed), length in edge units
// (resized cells' edges count at their size), closed or not.
export function cutList(model) {
  return model.strips.map((strip, index) => ({
    index,
    spans: strip.edgeKeys.length,
    units: strip.edgeKeys.reduce((sum, key) => sum + (model.spanSize?.get(key) ?? 1), 0),
    closed: !!strip.closed,
  }));
}

// Strips of the same length, longest first: [{ spans, units, closed, count, cutMM }].
export function groupCutList(list, settings) {
  const groups = new Map();
  for (const s of list) {
    const key = `${s.spans}|${s.units.toFixed(6)}|${s.closed}`;
    if (!groups.has(key)) groups.set(key, { spans: s.spans, units: s.units, closed: s.closed, count: 0 });
    groups.get(key).count++;
  }
  return [...groups.values()]
    .map((g) => ({ ...g, cutMM: g.units * settings.spanMM + 2 * settings.endMM }))
    .sort((a, b) => b.cutMM - a.cutMM || b.spans - a.spans);
}

// The largest strip width that can lie flat: the small triangles close up
// when strips are 1/sqrt(3) of a span wide.
export const maxWidthMM = (spanMM) => spanMM / Math.sqrt(3);

// Lay the strips out on sheets. Returns { sheets, tooLong, usable } where each
// sheet is { kind: "straight" | "diagonal", pieces, segments, holes } in mm,
// origin at the sheet's top left, y down:
//   pieces: [{ spans, cutMM, spare, closed, corners: [[x,y] x4], centre: [x,y], angle }]
//   segments: [[x1, y1, x2, y2]], merged cut lines
//   holes: [[x, y]]
// tooLong lists strips that fit no sheet (longer than the usable diagonal).
export function layoutSheets(list, settings) {
  const S = settings.sheetIn * IN;
  const M = settings.marginIn * IN;
  const U = S - 2 * M;
  const W = settings.widthMM;
  const D = U * Math.SQRT2;
  const groups = groupCutList(list, settings);
  const strips = [];
  for (const g of groups) for (let i = 0; i < g.count; i++) strips.push({ spans: g.spans, closed: g.closed, cutMM: g.cutMM, spare: false });

  const straightRows = () => {
    const rows = [];
    for (let i = 0; (i + 1) * W <= U + 1e-9; i++) rows.push({ t: M + i * W, len: U, used: 0, items: [] });
    return rows;
  };
  const diagonalRows = () => {
    // rows parallel to the diagonal, centred at perpendicular offset t
    const rows = [];
    for (let k = 0; ; k++) {
      let any = false;
      for (const t of k === 0 ? [0] : [k * W, -k * W]) {
        const len = D - 2 * (Math.abs(t) + W / 2);
        if (len > W) {
          rows.push({ t, len, used: 0, items: [] });
          any = true;
        }
      }
      if (!any) break;
    }
    return rows.sort((a, b) => a.t - b.t);
  };

  const sheets = [];
  const tooLong = [];
  const fits = (row, L) => row.len - row.used >= L - 1e-9;
  for (const strip of strips) {
    if (strip.cutMM > D - W + 1e-9) {
      tooLong.push(strip);
      continue;
    }
    let row = null;
    for (const sheet of sheets) {
      row = sheet.rows.find((r) => fits(r, strip.cutMM));
      if (row) break;
    }
    if (!row) {
      const kind = strip.cutMM > U ? "diagonal" : "straight";
      const sheet = { kind, rows: kind === "diagonal" ? diagonalRows() : straightRows() };
      sheets.push(sheet);
      row = sheet.rows.find((r) => fits(r, strip.cutMM));
    }
    row.used += strip.cutMM;
    row.items.push(strip);
  }

  // spares: what is left of each row, longest design length that fits first
  if (settings.spares) {
    const lengths = groups.map((g) => g);
    for (const sheet of sheets) {
      for (const row of sheet.rows) {
        for (;;) {
          const g = lengths.find((x) => fits(row, x.cutMM));
          if (!g) break;
          row.used += g.cutMM;
          row.items.push({ spans: g.spans, closed: g.closed, cutMM: g.cutMM, spare: true });
        }
      }
    }
  }

  // to sheet coordinates. A row's frame: s along it, t across it.
  const c = S / 2;
  const u = [Math.SQRT1_2, Math.SQRT1_2];
  const n = [-Math.SQRT1_2, Math.SQRT1_2];
  const out = sheets.map((sheet) => {
    const P =
      sheet.kind === "straight"
        ? (s, t) => [s, t]
        : (s, t) => [c + s * u[0] + t * n[0], c + s * u[1] + t * n[1]];
    const pieces = [];
    const lines = new Map(); // "axis|at" -> [[a, b]]
    const add = (axis, at, a, b) => {
      const key = `${axis}|${at.toFixed(4)}`;
      if (!lines.has(key)) lines.set(key, { axis, at, spans: [] });
      lines.get(key).spans.push([a, b]);
    };
    const holes = [];
    for (const row of sheet.rows) {
      if (!row.items.length) continue;
      let s0, t0, t1;
      if (sheet.kind === "straight") {
        s0 = M + (U - row.used) / 2;
        t0 = row.t;
        t1 = row.t + W;
      } else {
        s0 = -row.used / 2;
        t0 = row.t - W / 2;
        t1 = row.t + W / 2;
      }
      for (const item of row.items) {
        const s1 = s0 + item.cutMM;
        const corners = [P(s0, t0), P(s1, t0), P(s1, t1), P(s0, t1)];
        const centre = P((s0 + s1) / 2, (t0 + t1) / 2);
        pieces.push({ spans: item.spans, cutMM: item.cutMM, spare: item.spare, closed: item.closed, corners, centre, angle: sheet.kind === "straight" ? 0 : 45 });
        add("t", t0, s0, s1);
        add("t", t1, s0, s1);
        add("s", s0, t0, t1);
        add("s", s1, t0, t1);
        if (settings.holes) {
          const tm = (t0 + t1) / 2;
          holes.push(P(s0 + settings.endMM, tm), P(s1 - settings.endMM, tm));
        }
        s0 = s1;
      }
    }
    const segments = [];
    for (const { axis, at, spans } of lines.values()) {
      spans.sort((a, b) => a[0] - b[0]);
      let cur = [...spans[0]];
      const emit = ([a, b]) => {
        const [p, q] = axis === "t" ? [P(a, at), P(b, at)] : [P(at, a), P(at, b)];
        segments.push([p[0], p[1], q[0], q[1]]);
      };
      for (const [a, b] of spans.slice(1)) {
        if (a <= cur[1] + 1e-6) cur[1] = Math.max(cur[1], b);
        else {
          emit(cur);
          cur = [a, b];
        }
      }
      emit(cur);
    }
    return { kind: sheet.kind, pieces, segments, holes };
  });
  return { sheets: out, tooLong, usable: U, sheetMM: S, marginMM: M };
}

const segmentLength = ([x1, y1, x2, y2]) => Math.hypot(x2 - x1, y2 - y1);
export const cuttingLengthMM = (sheet) => sheet.segments.reduce((sum, s) => sum + segmentLength(s), 0);

// ---- files ----------------------------------------------------------------

const f3 = (x) => (Math.round(x * 1000) / 1000).toString();

// The cut file for a cutting machine: full size, lines and holes only.
export function sheetSVG(sheet, settings) {
  const S = settings.sheetIn * IN;
  const r = settings.holeMM / 2;
  const lines = sheet.segments.map(([x1, y1, x2, y2]) => `<path d="M${f3(x1)},${f3(y1)} L${f3(x2)},${f3(y2)}"/>`);
  const holes = sheet.holes.map(([x, y]) => `<circle cx="${f3(x)}" cy="${f3(y)}" r="${f3(r)}"/>`);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${settings.sheetIn}in" height="${settings.sheetIn}in" viewBox="0 0 ${f3(S)} ${f3(S)}">\n` +
    `<g fill="none" stroke="#000" stroke-width="0.25">\n${[...lines, ...holes].join("\n")}\n</g>\n</svg>\n`
  );
}

export const pieceLabel = (piece) =>
  `${Math.round(piece.cutMM)} mm - ${piece.spans} span${piece.spans === 1 ? "" : "s"}${piece.closed ? " loop" : ""}${piece.spare ? " (spare)" : ""}`;

// Helvetica advance widths (per 1000 em) for the characters labels use.
const HELVETICA = { " ": 278, "-": 333, "(": 333, ")": 333, ".": 278, ",": 278, ":": 278, "x": 500, "/": 278 };
for (const d of "0123456789") HELVETICA[d] = 556;
Object.assign(HELVETICA, { a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, y: 500, z: 500 });
const textWidth = (text, size) => [...text].reduce((w, ch) => w + (HELVETICA[ch] ?? 600), 0) * size / 1000;
const pdfString = (text) => "(" + text.replace(/[^\x20-\x7e]/g, "-").replace(/([\\()])/g, "\\$1") + ")";

// The map: one PDF page per sheet at full size, every piece outlined and
// labelled with its cut length and spans (spares in blue), holes drawn.
export function mapPDF(sheets, settings, title = "Cut sheets") {
  const S = settings.sheetIn * IN;
  const pt = 72 / IN;
  const X = (x) => (x * pt).toFixed(2);
  const Y = (y) => ((S - y) * pt).toFixed(2);
  const pages = sheets.map((sheet, i) => {
    const ops = ["0.25 w 0 0 0 RG"];
    // outline of the sheet, light
    ops.push(`0.6 0.6 0.6 RG 0 0 ${X(S)} ${X(S)} re S 0 0 0 RG`);
    for (const p of sheet.pieces) {
      const [a, ...rest] = p.corners;
      ops.push(`${X(a[0])} ${Y(a[1])} m ${rest.map(([x, y]) => `${X(x)} ${Y(y)} l`).join(" ")} h S`);
    }
    const r = settings.holeMM / 2;
    const k = 0.5523 * r;
    for (const [x, y] of sheet.holes) {
      ops.push(
        `${X(x + r)} ${Y(y)} m ${X(x + r)} ${Y(y + k)} ${X(x + k)} ${Y(y + r)} ${X(x)} ${Y(y + r)} c ` +
          `${X(x - k)} ${Y(y + r)} ${X(x - r)} ${Y(y + k)} ${X(x - r)} ${Y(y)} c ` +
          `${X(x - r)} ${Y(y - k)} ${X(x - k)} ${Y(y - r)} ${X(x)} ${Y(y - r)} c ` +
          `${X(x + k)} ${Y(y - r)} ${X(x + r)} ${Y(y - k)} ${X(x + r)} ${Y(y)} c S`,
      );
    }
    // labels, along each piece, centred, sized to the strip width
    const size = Math.min(10, Math.max(3, settings.widthMM * 0.5 * pt));
    for (const p of sheet.pieces) {
      const text = pieceLabel(p);
      const w = textWidth(text, size);
      const ang = (-p.angle * Math.PI) / 180; // y flips, so the turn flips
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      const cx = p.centre[0] * pt;
      const cy = (S - p.centre[1]) * pt;
      // start of the text: back half its width along, down a third of its size across
      const x0 = cx - (w / 2) * cos + (size * 0.35) * sin;
      const y0 = cy - (w / 2) * sin - (size * 0.35) * cos;
      const colour = p.spare ? "0.18 0.44 0.75" : "0.75 0.22 0.17";
      ops.push(`BT ${colour} rg /F1 ${size.toFixed(2)} Tf ${cos.toFixed(5)} ${sin.toFixed(5)} ${(-sin).toFixed(5)} ${cos.toFixed(5)} ${x0.toFixed(2)} ${y0.toFixed(2)} Tm ${pdfString(text)} Tj ET`);
    }
    const head = `${title}: sheet ${i + 1} of ${sheets.length}`;
    ops.push(`BT 0.2 0.2 0.2 rg /F1 9 Tf ${X(settings.marginIn * IN)} ${Y(settings.marginIn * IN * 0.55)} Td ${pdfString(head)} Tj ET`);
    return ops.join("\n");
  });

  // objects: 1 catalog, 2 pages, 3 font, then a page and its contents per sheet
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  const kids = pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ");
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  pages.forEach((content, i) => {
    const pageId = 4 + 2 * i;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${X(S)} ${X(S)}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf; // ASCII only, so its length in characters is its length in bytes
}

// ---- model size -----------------------------------------------------------

// How wide a point cloud is, at its widest and at its narrowest, in the
// points' units (edge lengths): the model's size whichever way it lies.
// Widths are sampled across directions spread evenly over the sphere
// (Fibonacci), then the best of each is refined by a small search around it.
export function modelWidths(points, directions = 1000) {
  if (!points.length) return { widest: 0, narrowest: 0 };
  const width = (d) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) {
      const x = p[0] * d[0] + p[1] * d[1] + p[2] * d[2];
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    return hi - lo;
  };
  const unit = (v) => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  let best = { widest: null, narrowest: null };
  for (let i = 0; i < directions; i++) {
    const z = 1 - (2 * i + 1) / directions;
    const r = Math.sqrt(1 - z * z);
    const phi = i * Math.PI * (3 - Math.sqrt(5));
    const d = [r * Math.cos(phi), r * Math.sin(phi), z];
    const w = width(d);
    if (!best.widest || w > best.widest.w) best.widest = { d, w };
    if (!best.narrowest || w < best.narrowest.w) best.narrowest = { d, w };
  }
  const refine = ({ d, w }, better) => {
    for (let step = 0.1; step > 1e-5; step /= 2) {
      for (let moved = true; moved; ) {
        moved = false;
        // two directions square to d
        const a = unit(Math.abs(d[0]) < 0.9 ? [0, -d[2], d[1]] : [-d[2], 0, d[0]]);
        const b = [d[1] * a[2] - d[2] * a[1], d[2] * a[0] - d[0] * a[2], d[0] * a[1] - d[1] * a[0]];
        for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const e = unit([d[0] + step * (x * a[0] + y * b[0]), d[1] + step * (x * a[1] + y * b[1]), d[2] + step * (x * a[2] + y * b[2])]);
          const we = width(e);
          if (better(we, w)) {
            d = e;
            w = we;
            moved = true;
            break;
          }
        }
      }
    }
    return w;
  };
  return { widest: refine(best.widest, (x, y) => x > y + 1e-12), narrowest: refine(best.narrowest, (x, y) => x < y - 1e-12) };
}
