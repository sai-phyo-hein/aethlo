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

/** A self-contained printable page of the plan (the browser saves it as PDF). */
export function planToPrintableHtml(plan: CommunityPlan, t: TFunction, lang: string): string {
  const money = (r: Range) => esc(formatCostRange(r, plan.currency, lang));
  const weeks = (r: Range) => esc(formatWeeks(r, t));
  const section = (title: string, items: string[]) =>
    items.length ? `<h2>${esc(title)}</h2><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "";

  const rows = plan.actions
    .map(
      (a) => `<tr><td>${a.priority}</td><td>${esc(a.title)}</td><td>${esc(t(`plan.level.${a.priorityLevel}`))}</td><td>${esc(a.owner || "-")}</td><td>${money(a.cost)}</td><td>${weeks(a.durationWeeks)}</td><td>${esc(t("plan.weekN", { n: a.startWeek }))}</td></tr>`
    )
    .join("");

  const actions = plan.actions
    .map(
      (a) => `<section class="action">
  <h3>${a.priority}. ${esc(a.title)} <span class="lvl ${a.priorityLevel}">${esc(t(`plan.level.${a.priorityLevel}`))}</span></h3>
  ${a.description ? `<p>${esc(a.description)}</p>` : ""}
  ${a.rationale ? `<p><b>${esc(t("plan.why"))}:</b> ${esc(a.rationale)}</p>` : ""}
  <p class="meta">${a.owner ? `<b>${esc(t("plan.owner"))}:</b> ${esc(a.owner)} · ` : ""}<b>${esc(t("plan.cost"))}:</b> ${money(a.cost)} · <b>${esc(t("plan.duration"))}:</b> ${weeks(a.durationWeeks)} · ${esc(t("plan.weekN", { n: a.startWeek }))}${a.dependsOn.length ? ` · <b>${esc(t("plan.dependsOn"))}:</b> ${a.dependsOn.map((d) => `#${d}`).join(", ")}` : ""}</p>
  ${a.steps.length ? `<p><b>${esc(t("plan.steps"))}</b></p><ol>${a.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}
  ${a.cost.breakdown.length ? `<p><b>${esc(t("plan.costBreakdown"))}</b></p><ul>${a.cost.breakdown.map((b) => `<li>${esc(b.item)}: ${esc(formatMoney(b.amount, plan.currency, lang))}</li>`).join("")}</ul>` : ""}
  ${a.successMeasure ? `<p><b>${esc(t("plan.successMeasure"))}:</b> ${esc(a.successMeasure)}</p>` : ""}
</section>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="${esc(lang)}"><head><meta charset="utf-8"><title>${esc(plan.title)}</title>
<style>
  body { font-family: "Sarabun", "Noto Sans Thai", system-ui, sans-serif; color: #18181b; max-width: 820px; margin: 32px auto; padding: 0 24px; line-height: 1.5; font-size: 13px; }
  h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 24px 0 8px; border-bottom: 1px solid #e4e4e7; padding-bottom: 4px; }
  h3 { font-size: 14px; margin: 0 0 6px; } .sub { color: #71717a; margin: 0 0 16px; }
  .tiles { display: flex; gap: 12px; } .tile { flex: 1; border: 1px solid #e4e4e7; border-radius: 8px; padding: 8px 12px; }
  .tile b { display: block; font-size: 15px; } .tile span { color: #71717a; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; } th, td { border: 1px solid #e4e4e7; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: #f4f4f5; } .action { border: 1px solid #e4e4e7; border-radius: 8px; padding: 10px 14px; margin: 10px 0; break-inside: avoid; }
  .meta { color: #3f3f46; } .lvl { font-size: 11px; font-weight: 500; border-radius: 999px; padding: 1px 8px; margin-left: 6px; }
  .high { background: #fee2e2; color: #b91c1c; } .medium { background: #fef3c7; color: #b45309; } .low { background: #e0f2fe; color: #0369a1; }
  .note { color: #71717a; font-style: italic; margin-top: 24px; }
</style></head><body>
<h1>${esc(plan.title)}</h1>
<p class="sub">${plan.community ? `${esc(plan.community)} · ` : ""}${esc(t("plan.version", { n: plan.version }))} · ${esc(new Date(plan.generatedAt).toLocaleString(lang))}</p>
${plan.summary ? `<p>${esc(plan.summary)}</p>` : ""}
<div class="tiles">
  <div class="tile"><span>${esc(t("plan.totalCost"))}</span><b>${money(plan.totalCost)}</b></div>
  <div class="tile"><span>${esc(t("plan.totalTime"))}</span><b>${weeks(plan.totalDurationWeeks)}</b></div>
  <div class="tile"><span>${esc(t("plan.actionsCount"))}</span><b>${plan.actions.length}</b></div>
</div>
${plan.problem ? `<h2>${esc(t("plan.problem"))}</h2><p>${esc(plan.problem)}</p>` : ""}
${plan.goal ? `<h2>${esc(t("plan.goal"))}</h2><p>${esc(plan.goal)}</p>` : ""}
<h2>${esc(t("plan.priorityOrder"))}</h2>
<table><thead><tr><th>#</th><th>${esc(t("plan.action"))}</th><th>${esc(t("plan.priorityLevel"))}</th><th>${esc(t("plan.owner"))}</th><th>${esc(t("plan.cost"))}</th><th>${esc(t("plan.duration"))}</th><th>${esc(t("plan.starts"))}</th></tr></thead><tbody>${rows}</tbody></table>
<h2>${esc(t("plan.breakdown"))}</h2>
${actions}
${plan.risks.length ? `<h2>${esc(t("plan.risks"))}</h2><ul>${plan.risks.map((r) => `<li><b>${esc(r.risk)}</b>${r.mitigation ? ` — ${esc(r.mitigation)}` : ""}</li>`).join("")}</ul>` : ""}
${section(t("plan.assumptions"), plan.assumptions)}
${section(t("plan.openQuestions"), plan.openQuestions)}
${section(t("plan.evidence"), plan.evidence)}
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
