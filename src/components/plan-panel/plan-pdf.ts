// Real PDF download of the plan (no print dialog). The printable page from
// planToPrintableHtml is laid out in a hidden A4-wide frame, drawn to a canvas
// (so Thai text comes out exactly as the browser shapes it, with no PDF font
// to embed) and cut into A4 pages between blocks, never through an action
// card, a table row or a line of text. jsPDF and html2canvas are loaded only
// when a PDF is asked for, so they stay out of the main bundle.

const PAGE_W = 794; // A4 width in CSS px at 96 dpi
const PAGE_H = 1123; // A4 height in CSS px
const MARGIN_X = 40;
const MARGIN_Y = 44;
const CONTENT_H = PAGE_H - 2 * MARGIN_Y;
const SCALE = 2; // canvas pixels per CSS px: sharp text

// Blocks a page may end after, and blocks a page must not cut through.
const BREAK_AFTER = "p, li, tr, table, ul, ol, .tiles, .action, h1, .sub";
const KEEP_WHOLE = ".action, .tiles, tr, li, p, h1, h2, h3";

/** Where to cut the content into pages (y offsets in CSS px from the top). */
export function pageCuts(
  height: number,
  breaks: number[],
  keepWhole: { top: number; bottom: number }[],
  pageHeight = CONTENT_H
): number[] {
  const ok = (y: number) => !keepWhole.some((b) => y > b.top + 0.5 && y < b.bottom - 0.5 && b.bottom - b.top < pageHeight);
  const candidates = Array.from(new Set(breaks.map((b) => Math.ceil(b))))
    .filter((y) => y > 0 && y < height && ok(y))
    .sort((a, b) => a - b);
  const cuts = [0];
  let start = 0;
  while (height - start > pageHeight) {
    const limit = start + pageHeight;
    // The lowest acceptable cut fills at least a third of the page.
    const best = candidates.filter((y) => y > start + pageHeight / 3 && y <= limit).pop();
    start = best ?? limit;
    cuts.push(start);
  }
  cuts.push(height);
  return cuts;
}

export async function downloadPlanPdf(html: string, fileName: string): Promise<void> {
  const [{ jsPDF }, { default: html2canvas }] = await Promise.all([import("jspdf"), import("html2canvas-pro")]);

  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${PAGE_W}px;height:${PAGE_H}px;border:0;visibility:hidden;`;
  document.body.appendChild(frame);
  try {
    const doc = frame.contentDocument;
    if (!doc) throw new Error("No document for the PDF frame");
    // The page's own screen margins give way to the PDF's page margins.
    const pdfCss = `<style>html,body{background:#fff}body{margin:0!important;max-width:none!important;padding:0 ${MARGIN_X}px!important}body>:first-child{margin-top:0}</style>`;
    doc.open();
    doc.write(html.replace("</head>", `${pdfCss}</head>`));
    doc.close();
    await doc.fonts?.ready;
    await new Promise((r) => setTimeout(r, 60));

    const body = doc.body;
    const top = body.getBoundingClientRect().top;
    const height = Math.ceil(body.scrollHeight);
    const rel = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { top: r.top - top, bottom: r.bottom - top };
    };
    const breaks = Array.from(body.querySelectorAll(BREAK_AFTER)).map((el) => rel(el).bottom);
    const keepWhole = Array.from(body.querySelectorAll(KEEP_WHOLE)).map(rel);
    const cuts = pageCuts(height, breaks, keepWhole);

    const canvas = await html2canvas(body, {
      scale: SCALE,
      backgroundColor: "#ffffff",
      width: PAGE_W,
      height,
      windowWidth: PAGE_W,
      windowHeight: height,
      useCORS: true,
      logging: false,
    });

    const pdf = new jsPDF({ unit: "px", format: [PAGE_W, PAGE_H], orientation: "portrait", hotfixes: ["px_scaling"] });
    const pages = cuts.length - 1;
    for (let i = 0; i < pages; i++) {
      const y0 = cuts[i];
      const h = cuts[i + 1] - y0;
      const slice = document.createElement("canvas");
      slice.width = canvas.width;
      slice.height = Math.max(1, Math.round(h * SCALE));
      const ctx = slice.getContext("2d")!;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, slice.width, slice.height);
      ctx.drawImage(canvas, 0, Math.round(y0 * SCALE), canvas.width, slice.height, 0, 0, slice.width, slice.height);
      if (i > 0) pdf.addPage([PAGE_W, PAGE_H], "portrait");
      pdf.addImage(slice.toDataURL("image/jpeg", 0.92), "JPEG", 0, MARGIN_Y, PAGE_W, h, undefined, "FAST");
      if (pages > 1) {
        pdf.setFontSize(9);
        pdf.setTextColor(150);
        pdf.text(`${i + 1} / ${pages}`, PAGE_W / 2, PAGE_H - MARGIN_Y / 2, { align: "center" });
      }
    }
    pdf.save(fileName);
  } finally {
    frame.remove();
  }
}
