import type { TFunction } from "i18next";
import type { CommunityPlan, Range } from "@/types/plan";

// Formatting and export of a CommunityPlan: shared by the plan panel and the
// two downloads (Markdown file, printable page for Save as PDF).

export function formatMoney(n: number, currency: string, lang: string): string {
  try {
    return new Intl.NumberFormat(lang === "th" ? "th-TH" : "en-US", {
      style: "currency",
      currency: currency || "THB",
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: 0,
    }).format(n);
  } catch {
    return `${n.toLocaleString()} ${currency}`;
  }
}

export function formatCostRange(r: Range, currency: string, lang: string): string {
  return r.min === r.max
    ? formatMoney(r.max, currency, lang)
    : `${formatMoney(r.min, currency, lang)} – ${formatMoney(r.max, currency, lang)}`;
}

export function formatWeeks(r: Range, t: TFunction): string {
  return r.min === r.max
    ? t("plan.weeks", { count: r.max })
    : t("plan.weeksRange", { min: r.min, max: r.max });
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "plan"
  );
}

export function planFileName(plan: CommunityPlan, ext: string): string {
  return `${slug(plan.title)}-v${plan.version}.${ext}`;
}

/** The plan as a Markdown document, labelled in the current UI language. */
export function planToMarkdown(plan: CommunityPlan, t: TFunction, lang: string): string {
  const money = (r: Range) => formatCostRange(r, plan.currency, lang);
  const out: string[] = [];
  out.push(`# ${plan.title}`, "");
  if (plan.community) out.push(`**${t("plan.community")}:** ${plan.community}  `);
  out.push(`**${t("plan.version", { n: plan.version })}** · ${new Date(plan.generatedAt).toLocaleString(lang)}`, "");
  if (plan.summary) out.push(plan.summary, "");
  if (plan.problem) out.push(`## ${t("plan.problem")}`, "", plan.problem, "");
  if (plan.goal) out.push(`## ${t("plan.goal")}`, "", plan.goal, "");

  out.push(`## ${t("plan.overview")}`, "");
  out.push(`| ${t("plan.totalCost")} | ${t("plan.totalTime")} | ${t("plan.actionsCount")} |`);
  out.push("|---|---|---|");
  out.push(`| ${money(plan.totalCost)} | ${formatWeeks(plan.totalDurationWeeks, t)} | ${plan.actions.length} |`, "");

  out.push(`## ${t("plan.priorityOrder")}`, "");
  out.push(`| # | ${t("plan.action")} | ${t("plan.priorityLevel")} | ${t("plan.owner")} | ${t("plan.cost")} | ${t("plan.duration")} | ${t("plan.starts")} |`);
  out.push("|---|---|---|---|---|---|---|");
  for (const a of plan.actions) {
    out.push(
      `| ${a.priority} | ${a.title} | ${t(`plan.level.${a.priorityLevel}`)} | ${a.owner || "-"} | ${money(a.cost)} | ${formatWeeks(a.durationWeeks, t)} | ${t("plan.weekN", { n: a.startWeek })} |`
    );
  }
  out.push("");

  out.push(`## ${t("plan.breakdown")}`, "");
  for (const a of plan.actions) {
    out.push(`### ${a.priority}. ${a.title}`, "");
    if (a.description) out.push(a.description, "");
    if (a.rationale) out.push(`**${t("plan.why")}:** ${a.rationale}`, "");
    if (a.owner) out.push(`**${t("plan.owner")}:** ${a.owner}  `);
    out.push(`**${t("plan.cost")}:** ${money(a.cost)}  `);
    out.push(`**${t("plan.duration")}:** ${formatWeeks(a.durationWeeks, t)} · ${t("plan.weekN", { n: a.startWeek })}  `);
    if (a.dependsOn.length) out.push(`**${t("plan.dependsOn")}:** ${a.dependsOn.map((d) => `#${d}`).join(", ")}  `);
    out.push("");
    if (a.steps.length) {
      out.push(`**${t("plan.steps")}**`, "");
      a.steps.forEach((s, i) => out.push(`${i + 1}. ${s}`));
      out.push("");
    }
    if (a.cost.breakdown.length) {
      out.push(`**${t("plan.costBreakdown")}**`, "");
      a.cost.breakdown.forEach((b) => out.push(`- ${b.item}: ${formatMoney(b.amount, plan.currency, lang)}`));
      out.push("");
    }
    if (a.successMeasure) out.push(`**${t("plan.successMeasure")}:** ${a.successMeasure}`, "");
  }

  if (plan.risks.length) {
    out.push(`## ${t("plan.risks")}`, "");
    plan.risks.forEach((r) => out.push(`- **${r.risk}**${r.mitigation ? ` — ${r.mitigation}` : ""}`));
    out.push("");
  }
  const list = (title: string, items: string[]) => {
    if (!items.length) return;
    out.push(`## ${title}`, "");
    items.forEach((x) => out.push(`- ${x}`));
    out.push("");
  };
  list(t("plan.assumptions"), plan.assumptions);
  list(t("plan.openQuestions"), plan.openQuestions);
  list(t("plan.evidence"), plan.evidence);
  out.push(`_${t("plan.disclaimer")}_`, "");
  return out.join("\n");
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// Colours of the printable page, matching the plan panel.
const LEVEL_COLOR: Record<string, { bar: string; bg: string; fg: string }> = {
  high: { bar: "#f87171", bg: "#fee2e2", fg: "#b91c1c" },
  medium: { bar: "#fbbf24", bg: "#fef3c7", fg: "#b45309" },
  low: { bar: "#38bdf8", bg: "#e0f2fe", fg: "#0369a1" },
};

/**
 * A self-contained, colour page of the plan, styled like the plan panel:
 * header band, coloured totals, a timeline, priority badges and action cards.
 * Used for Print and for the PDF download (plan-pdf.ts draws it). Blocks
 * marked .keep are never cut across two PDF pages.
 */
export function planToPrintableHtml(plan: CommunityPlan, t: TFunction, lang: string): string {
  const money = (r: Range) => esc(formatCostRange(r, plan.currency, lang));
  const weeks = (r: Range) => esc(formatWeeks(r, t));
  const lvl = (l: string) => `<span class="lvl lvl-${l}">${esc(t(`plan.level.${l}`))}</span>`;
  const list = (title: string, items: string[], cls: string) =>
    items.length
      ? `<h2>${esc(title)}</h2><ul class="dots ${cls}">${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`
      : "";

  const total = Math.max(1, plan.totalDurationWeeks.max);
  const ticks = Array.from(new Set([0, Math.round(total / 4), Math.round(total / 2), Math.round((3 * total) / 4), total]));
  const timeline = `<div class="timeline keep">
  ${plan.actions
    .map((a) => {
      const left = (a.startWeek / total) * 100;
      const width = Math.min(Math.max(2, (a.durationWeeks.max / total) * 100), 100 - left);
      const minW = Math.min((a.durationWeeks.min / total) * 100, width);
      const c = LEVEL_COLOR[a.priorityLevel] ?? LEVEL_COLOR.medium;
      return `<div class="tl-row"><span class="tl-n">${a.priority}</span><span class="tl-name">${esc(a.title)}</span><span class="tl-track"><span class="tl-bar" style="left:${left}%;width:${width}%;background:${c.bg};border-color:${c.bar}"><span class="tl-min" style="width:${width ? (minW / width) * 100 : 0}%;background:${c.bar}"></span></span></span></div>`;
    })
    .join("")}
  <div class="tl-axis"><span></span><span></span><span class="tl-ticks">${ticks
    .map((w) => `<span style="left:${(w / total) * 100}%">${esc(t("plan.weekN", { n: w }))}</span>`)
    .join("")}</span></div>
  <div class="legend">${(["high", "medium", "low"] as const).map((l) => `<span><i style="background:${LEVEL_COLOR[l].bar}"></i>${esc(t(`plan.level.${l}`))}</span>`).join("")}</div>
</div>`;

  const rows = plan.actions
    .map(
      (a) => `<tr><td class="num"><span class="dot">${a.priority}</span></td><td><b>${esc(a.title)}</b></td><td>${lvl(a.priorityLevel)}</td><td>${esc(a.owner || "-")}</td><td class="nowrap">${money(a.cost)}</td><td class="nowrap">${weeks(a.durationWeeks)}</td><td class="nowrap">${esc(t("plan.weekN", { n: a.startWeek }))}</td></tr>`
    )
    .join("");

  const actions = plan.actions
    .map((a) => {
      const c = LEVEL_COLOR[a.priorityLevel] ?? LEVEL_COLOR.medium;
      const breakdown = a.cost.breakdown.length
        ? `<table class="costs"><tbody>${a.cost.breakdown
            .map((b) => `<tr><td>${esc(b.item)}</td><td class="amt">${esc(formatMoney(b.amount, plan.currency, lang))}</td></tr>`)
            .join("")}</tbody></table>`
        : "";
      return `<section class="action" style="border-left-color:${c.bar}">
  <h3><span class="dot">${a.priority}</span><span class="atitle">${esc(a.title)}</span>${lvl(a.priorityLevel)}</h3>
  <div class="chips">
    ${a.owner ? `<span class="chip"><b>${esc(t("plan.owner"))}</b> ${esc(a.owner)}</span>` : ""}
    <span class="chip chip-cost"><b>${esc(t("plan.cost"))}</b> ${money(a.cost)}</span>
    <span class="chip chip-time"><b>${esc(t("plan.duration"))}</b> ${weeks(a.durationWeeks)} · ${esc(t("plan.weekN", { n: a.startWeek }))}</span>
    ${a.dependsOn.length ? `<span class="chip"><b>${esc(t("plan.dependsOn"))}</b> ${a.dependsOn.map((d) => `#${d}`).join(", ")}</span>` : ""}
  </div>
  ${a.description ? `<p>${esc(a.description)}</p>` : ""}
  ${a.rationale ? `<p class="why"><b>${esc(t("plan.why"))}:</b> ${esc(a.rationale)}</p>` : ""}
  <div class="cols">
    ${a.steps.length ? `<div><p class="label">${esc(t("plan.steps"))}</p><ol>${a.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>` : ""}
    ${breakdown ? `<div><p class="label">${esc(t("plan.costBreakdown"))}</p>${breakdown}</div>` : ""}
  </div>
  ${a.successMeasure ? `<p class="success"><b>${esc(t("plan.successMeasure"))}:</b> ${esc(a.successMeasure)}</p>` : ""}
</section>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="${esc(lang)}"><head><meta charset="utf-8"><title>${esc(plan.title)}</title>
<style>
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4; margin: 14mm; }
  body { font-family: system-ui, -apple-system, "Segoe UI", "Sarabun", "Noto Sans Thai", "Leelawadee UI", Tahoma, sans-serif; color: #27272a; max-width: 820px; margin: 24px auto; padding: 0 24px; line-height: 1.5; font-size: 12.5px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: #3d9684; margin: 22px 0 10px; padding-bottom: 5px; border-bottom: 2px solid #d1fae5; }
  p { margin: 0 0 6px; }
  .band { background: linear-gradient(135deg, #4bb09a, #2f7f70); color: #fff; border-radius: 14px; padding: 18px 22px; }
  .band .kicker { display: inline-block; background: #fde68a; color: #92400e; font-size: 10.5px; font-weight: 600; border-radius: 999px; padding: 2px 10px; margin-bottom: 8px; }
  .band h1 { font-size: 22px; line-height: 1.25; margin: 0 0 4px; }
  .band .sub { color: #d1fae5; font-size: 11.5px; margin: 0; }
  .summary { font-size: 13px; color: #3f3f46; margin: 14px 2px 0; }
  .tiles { display: flex; gap: 10px; margin-top: 14px; }
  .tile { flex: 1; border-radius: 10px; padding: 10px 14px; border: 1px solid; }
  .tile span { display: block; font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  .tile b { display: block; font-size: 16px; margin-top: 2px; }
  .t-cost { background: #fffbeb; border-color: #fde68a; } .t-cost span { color: #b45309; }
  .t-time { background: #f0f9ff; border-color: #bae6fd; } .t-time span { color: #0369a1; }
  .t-acts { background: #ecfdf5; border-color: #a7f3d0; } .t-acts span { color: #047857; }
  .pg { display: flex; gap: 10px; margin-top: 14px; }
  .pg > div { flex: 1; border-radius: 10px; padding: 10px 14px; border-left: 4px solid; }
  .pg .problem { background: #fef2f2; border-color: #f87171; } .pg .goal { background: #f0fdf4; border-color: #4ade80; }
  .pg .label { margin-bottom: 3px; }
  .label { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: #71717a; margin: 0 0 4px; }
  .timeline { border: 1px solid #e4e4e7; border-radius: 10px; padding: 12px 14px 10px; }
  .tl-row, .tl-axis { display: grid; grid-template-columns: 22px 190px 1fr; align-items: center; gap: 8px; }
  .tl-row { height: 22px; }
  .tl-n { font-size: 11px; color: #71717a; text-align: right; font-variant-numeric: tabular-nums; }
  .tl-name { font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tl-track { position: relative; height: 12px; background: #f4f4f5; border-radius: 4px; }
  .tl-bar { position: absolute; top: 0; bottom: 0; border-radius: 4px; border: 1px solid; overflow: hidden; }
  .tl-min { display: block; height: 100%; }
  .tl-ticks { position: relative; height: 16px; }
  .tl-ticks span { position: absolute; top: 3px; transform: translateX(-50%); font-size: 9.5px; color: #a1a1aa; white-space: nowrap; }
  .tl-ticks span:first-child { transform: none; } .tl-ticks span:last-child { transform: translateX(-100%); }
  .legend { display: flex; gap: 14px; justify-content: flex-end; font-size: 10px; color: #71717a; margin-top: 6px; }
  .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 4px; vertical-align: -1px; }
  table { width: 100%; border-collapse: separate; border-spacing: 0; }
  .plan-table { border: 1px solid #e4e4e7; border-radius: 10px; overflow: hidden; }
  .plan-table th { background: #ecfdf5; color: #047857; font-size: 10.5px; text-transform: uppercase; letter-spacing: .04em; text-align: left; padding: 7px 8px; }
  .plan-table td { padding: 7px 8px; border-top: 1px solid #f4f4f5; vertical-align: top; }
  .plan-table tr:nth-child(even) td { background: #fafafa; }
  .num { width: 30px; } .nowrap { white-space: nowrap; }
  .dot { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; background: #18181b; color: #fff; font-size: 10.5px; font-weight: 700; flex-shrink: 0; }
  .lvl { display: inline-block; font-size: 10px; font-weight: 600; border-radius: 999px; padding: 1px 8px; white-space: nowrap; }
  .lvl-high { background: #fee2e2; color: #b91c1c; } .lvl-medium { background: #fef3c7; color: #b45309; } .lvl-low { background: #e0f2fe; color: #0369a1; }
  .action { border: 1px solid #e4e4e7; border-left: 5px solid; border-radius: 10px; padding: 12px 14px; margin: 10px 0; break-inside: avoid; }
  .action h3 { display: flex; align-items: center; gap: 8px; font-size: 14px; margin: 0 0 8px; }
  .atitle { flex: 1; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  .chip { background: #f4f4f5; border-radius: 6px; padding: 2px 8px; font-size: 11px; }
  .chip b { color: #71717a; font-weight: 600; margin-right: 2px; }
  .chip-cost { background: #fffbeb; } .chip-time { background: #f0f9ff; }
  .why { color: #52525b; }
  .cols { display: flex; gap: 16px; margin-top: 6px; } .cols > div { flex: 1; min-width: 0; }
  ol { margin: 0; padding-left: 18px; } ol li { margin-bottom: 2px; }
  .costs td { padding: 3px 0; border-bottom: 1px dashed #e4e4e7; } .costs .amt { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; color: #b45309; }
  .success { background: #f0fdf4; border-radius: 6px; padding: 6px 10px; margin-top: 8px; color: #166534; }
  .risk { display: flex; gap: 10px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 8px 12px; margin-bottom: 6px; }
  .risk b { color: #92400e; } .risk .arrow { color: #d97706; }
  ul.dots { list-style: none; padding: 0; margin: 0; } ul.dots li { position: relative; padding-left: 16px; margin-bottom: 4px; }
  ul.dots li::before { content: ""; position: absolute; left: 2px; top: 7px; width: 7px; height: 7px; border-radius: 999px; }
  .d-assume li::before { background: #a1a1aa; } .d-question li::before { background: #38bdf8; } .d-evidence li::before { background: #4bb09a; }
  .note { color: #71717a; font-style: italic; margin-top: 22px; padding-top: 10px; border-top: 1px solid #e4e4e7; font-size: 11px; }
</style></head><body>
<div class="band keep">
  <span class="kicker">${esc(t("plan.panelTitle"))}</span>
  <h1>${esc(plan.title)}</h1>
  <p class="sub">${plan.community ? `${esc(plan.community)} · ` : ""}${esc(t("plan.version", { n: plan.version }))} · ${esc(new Date(plan.generatedAt).toLocaleString(lang))}</p>
</div>
${plan.summary ? `<p class="summary">${esc(plan.summary)}</p>` : ""}
<div class="tiles keep">
  <div class="tile t-cost"><span>${esc(t("plan.totalCost"))}</span><b>${money(plan.totalCost)}</b></div>
  <div class="tile t-time"><span>${esc(t("plan.totalTime"))}</span><b>${weeks(plan.totalDurationWeeks)}</b></div>
  <div class="tile t-acts"><span>${esc(t("plan.actionsCount"))}</span><b>${plan.actions.length}</b></div>
</div>
${plan.problem || plan.goal ? `<div class="pg keep">${plan.problem ? `<div class="problem"><p class="label">${esc(t("plan.problem"))}</p><p>${esc(plan.problem)}</p></div>` : ""}${plan.goal ? `<div class="goal"><p class="label">${esc(t("plan.goal"))}</p><p>${esc(plan.goal)}</p></div>` : ""}</div>` : ""}
<h2>${esc(t("plan.timeline"))}</h2>
${timeline}
<h2>${esc(t("plan.priorityOrder"))}</h2>
<table class="plan-table"><thead><tr><th>#</th><th>${esc(t("plan.action"))}</th><th>${esc(t("plan.priorityLevel"))}</th><th>${esc(t("plan.owner"))}</th><th>${esc(t("plan.cost"))}</th><th>${esc(t("plan.duration"))}</th><th>${esc(t("plan.starts"))}</th></tr></thead><tbody>${rows}</tbody></table>
<h2>${esc(t("plan.breakdown"))}</h2>
${actions}
${plan.risks.length ? `<h2>${esc(t("plan.risks"))}</h2>${plan.risks.map((r) => `<div class="risk keep"><div><b>${esc(r.risk)}</b>${r.mitigation ? ` <span class="arrow">→</span> ${esc(r.mitigation)}` : ""}</div></div>`).join("")}` : ""}
${list(t("plan.openQuestions"), plan.openQuestions, "d-question")}
${list(t("plan.assumptions"), plan.assumptions, "d-assume")}
${list(t("plan.evidence"), plan.evidence, "d-evidence")}
<p class="note">${esc(t("plan.disclaimer"))}</p>
</body></html>`;
}

export function downloadText(text: string, fileName: string, type: string): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Print the plan (the browser's print dialog offers Save as PDF) from a
 * hidden iframe, so no pop-up blocker gets in the way.
 */
export function printHtml(html: string): void {
  const frame = document.createElement("iframe");
  frame.style.position = "fixed";
  frame.style.width = "0";
  frame.style.height = "0";
  frame.style.border = "0";
  frame.setAttribute("aria-hidden", "true");
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  if (!doc || !frame.contentWindow) {
    frame.remove();
    return;
  }
  doc.open();
  doc.write(html);
  doc.close();
  const win = frame.contentWindow;
  // Give the page a beat to lay out (fonts) before printing.
  setTimeout(() => {
    win.onafterprint = () => frame.remove();
    win.focus();
    win.print();
    // Fallback for browsers that never fire afterprint.
    setTimeout(() => frame.isConnected && frame.remove(), 120_000);
  }, 250);
}
