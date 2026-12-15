import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ClipboardList,
  X,
  Download,
  Printer,
  Loader2,
  ChevronDown,
  ChevronUp,
  Wallet,
  CalendarClock,
  ListOrdered,
  AlertTriangle,
} from "lucide-react";
import { useChatStore } from "@/store/useChatStore";
import type { CommunityPlan, PlanAction, PriorityLevel } from "@/types/plan";
import {
  downloadText,
  formatCostRange,
  formatMoney,
  formatWeeks,
  planFileName,
  planToMarkdown,
  planToPrintableHtml,
  printHtml,
} from "./plan-format";

const LEVEL_CLASS: Record<PriorityLevel, string> = {
  high: "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300",
  medium: "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  low: "bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
};

const BAR_CLASS: Record<PriorityLevel, string> = {
  high: "bg-red-400 dark:bg-red-500/70",
  medium: "bg-amber-400 dark:bg-amber-500/70",
  low: "bg-sky-400 dark:bg-sky-500/70",
};

const scrollbar =
  "[&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-300/60 dark:[&::-webkit-scrollbar-thumb]:bg-zinc-700/60";

/**
 * The plan panel on the right of the chat session (Plan mode's artifact).
 * Shows the session's latest plan, a "drafting" state while the planner
 * runs, and downloads (Markdown, and a printable page for Save as PDF).
 * Below lg it overlays the chat instead of squeezing it.
 */
export const PlanPanel = () => {
  const { t, i18n } = useTranslation();
  const plan = useChatStore((s) => s.plan);
  const planStatus = useChatStore((s) => s.planStatus);
  const planOpen = useChatStore((s) => s.planOpen);
  const setPlanOpen = useChatStore((s) => s.setPlanOpen);
  const lang = i18n.language?.startsWith("th") ? "th" : "en";

  if (!planOpen) return null;

  return (
    <aside
      aria-label={t("plan.panelTitle")}
      className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-zinc-200 bg-white shadow-2xl sm:w-[440px] lg:static lg:z-auto lg:w-[420px] lg:shrink-0 lg:shadow-none xl:w-[480px] dark:border-zinc-800 dark:bg-zinc-900"
    >
      <header className="flex items-center gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <ClipboardList className="h-4 w-4 text-amber-500" />
        <h2 className="flex-1 truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          {t("plan.panelTitle")}
          {plan && (
            <span className="ml-2 text-xs font-normal text-zinc-500">{t("plan.version", { n: plan.version })}</span>
          )}
        </h2>
        {plan && (
          <>
            <button
              type="button"
              title={t("plan.downloadMd")}
              aria-label={t("plan.downloadMd")}
              onClick={() => downloadText(planToMarkdown(plan, t, lang), planFileName(plan, "md"), "text/markdown")}
              className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <Download className="h-4 w-4" />
            </button>
            <button
              type="button"
              title={t("plan.downloadPdf")}
              aria-label={t("plan.downloadPdf")}
              onClick={() => printHtml(planToPrintableHtml(plan, t, lang))}
              className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <Printer className="h-4 w-4" />
            </button>
          </>
        )}
        <button
          type="button"
          aria-label={t("plan.close")}
          onClick={() => setPlanOpen(false)}
          className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      {planStatus === "drafting" && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {plan ? t("plan.revising") : t("plan.drafting")}
        </div>
      )}
      {planStatus === "error" && (
        <div className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle className="h-3.5 w-3.5" />
          {t("plan.error")}
        </div>
      )}

      <div className={`flex-1 overflow-y-auto px-4 py-4 ${scrollbar}`}>
        {plan ? (
          <PlanBody plan={plan} lang={lang} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <ClipboardList className="mb-3 h-10 w-10 text-zinc-300 dark:text-zinc-600" />
            <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">{t("plan.emptyTitle")}</p>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{t("plan.emptyBody")}</p>
          </div>
        )}
      </div>
    </aside>
  );
};

const PlanBody = ({ plan, lang }: { plan: CommunityPlan; lang: string }) => {
  const { t } = useTranslation();
  return (
    <div className="space-y-5 text-sm text-zinc-800 dark:text-zinc-200">
      <div>
        <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">{plan.title}</h3>
        {plan.community && <p className="mt-0.5 text-xs text-zinc-500">{plan.community}</p>}
        {plan.summary && <p className="mt-2 leading-relaxed">{plan.summary}</p>}
      </div>

      <div className="grid grid-cols-3 gap-2">
        <Tile icon={Wallet} label={t("plan.totalCost")} value={formatCostRange(plan.totalCost, plan.currency, lang)} />
        <Tile icon={CalendarClock} label={t("plan.totalTime")} value={formatWeeks(plan.totalDurationWeeks, t)} />
        <Tile icon={ListOrdered} label={t("plan.actionsCount")} value={String(plan.actions.length)} />
      </div>

      {(plan.problem || plan.goal) && (
        <div className="space-y-2 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-800/60">
          {plan.problem && (
            <p>
              <span className="font-medium">{t("plan.problem")}: </span>
              {plan.problem}
            </p>
          )}
          {plan.goal && (
            <p>
              <span className="font-medium">{t("plan.goal")}: </span>
              {plan.goal}
            </p>
          )}
        </div>
      )}

      <Timeline plan={plan} />

      <section>
        <SectionTitle>{t("plan.priorityOrder")}</SectionTitle>
        <div className="space-y-2">
          {plan.actions.map((a) => (
            <ActionCard key={a.priority} action={a} currency={plan.currency} lang={lang} />
          ))}
        </div>
      </section>

      {plan.risks.length > 0 && (
        <section>
          <SectionTitle>{t("plan.risks")}</SectionTitle>
          <ul className="space-y-1.5">
            {plan.risks.map((r, i) => (
              <li key={i}>
                <span className="font-medium">{r.risk}</span>
                {r.mitigation && <span className="text-zinc-600 dark:text-zinc-400"> — {r.mitigation}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <BulletSection title={t("plan.openQuestions")} items={plan.openQuestions} />
      <BulletSection title={t("plan.assumptions")} items={plan.assumptions} />
      <BulletSection title={t("plan.evidence")} items={plan.evidence} />
      <p className="text-xs italic text-zinc-500">{t("plan.disclaimer")}</p>
    </div>
  );
};

const SectionTitle = ({ children }: { children: ReactNode }) => (
  <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{children}</h4>
);

const BulletSection = ({ title, items }: { title: string; items: string[] }) =>
  items.length ? (
    <section>
      <SectionTitle>{title}</SectionTitle>
      <ul className="list-disc space-y-1 pl-5">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </section>
  ) : null;

const Tile = ({ icon: Icon, label, value }: { icon: typeof Wallet; label: string; value: string }) => (
  <div className="rounded-lg border border-zinc-200 p-2.5 dark:border-zinc-700">
    <div className="flex items-center gap-1 text-[11px] text-zinc-500 dark:text-zinc-400">
      <Icon className="h-3 w-3" />
      <span className="truncate">{label}</span>
    </div>
    <div className="mt-1 text-sm font-semibold leading-tight text-zinc-900 dark:text-zinc-100">{value}</div>
  </div>
);

/** A small Gantt: one bar per action, from startWeek over its max duration. */
const Timeline = ({ plan }: { plan: CommunityPlan }) => {
  const { t } = useTranslation();
  const total = Math.max(1, plan.totalDurationWeeks.max);
  return (
    <section>
      <SectionTitle>{t("plan.timeline")}</SectionTitle>
      <div className="space-y-1.5">
        {plan.actions.map((a) => {
          const left = (a.startWeek / total) * 100;
          const width = Math.max(2, (a.durationWeeks.max / total) * 100);
          return (
            <div key={a.priority} className="flex items-center gap-2" title={`${a.title} · ${formatWeeks(a.durationWeeks, t)}`}>
              <span className="w-5 shrink-0 text-right text-xs tabular-nums text-zinc-500">{a.priority}</span>
              <div className="relative h-3 flex-1 rounded bg-zinc-100 dark:bg-zinc-800">
                <div
                  className={`absolute inset-y-0 rounded ${BAR_CLASS[a.priorityLevel]}`}
                  style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
                />
              </div>
            </div>
          );
        })}
        <div className="flex justify-between pl-7 text-[10px] text-zinc-400">
          <span>{t("plan.weekN", { n: 0 })}</span>
          <span>{t("plan.weekN", { n: total })}</span>
        </div>
      </div>
    </section>
  );
};

const ActionCard = ({ action: a, currency, lang }: { action: PlanAction; currency: string; lang: string }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(a.priority === 1);
  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-700">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-start gap-3 p-3 text-left"
      >
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
          {a.priority}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-zinc-900 dark:text-zinc-100">{a.title}</span>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${LEVEL_CLASS[a.priorityLevel]}`}>
              {t(`plan.level.${a.priorityLevel}`)}
            </span>
          </span>
          <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">
            {formatCostRange(a.cost, currency, lang)} · {formatWeeks(a.durationWeeks, t)} · {t("plan.weekN", { n: a.startWeek })}
            {a.owner ? ` · ${a.owner}` : ""}
          </span>
        </span>
        {open ? <ChevronUp className="mt-1 h-4 w-4 text-zinc-400" /> : <ChevronDown className="mt-1 h-4 w-4 text-zinc-400" />}
      </button>
      {open && (
        <div className="space-y-2.5 border-t border-zinc-200 px-3 py-3 text-[13px] dark:border-zinc-700">
          {a.description && <p>{a.description}</p>}
          {a.rationale && (
            <p className="text-zinc-600 dark:text-zinc-400">
              <span className="font-medium text-zinc-800 dark:text-zinc-200">{t("plan.why")}: </span>
              {a.rationale}
            </p>
          )}
          {a.dependsOn.length > 0 && (
            <p className="text-xs text-zinc-500">
              {t("plan.dependsOn")}: {a.dependsOn.map((d) => `#${d}`).join(", ")}
            </p>
          )}
          {a.steps.length > 0 && (
            <div>
              <p className="mb-1 font-medium">{t("plan.steps")}</p>
              <ol className="list-decimal space-y-0.5 pl-5">
                {a.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            </div>
          )}
          {a.cost.breakdown.length > 0 && (
            <div>
              <p className="mb-1 font-medium">{t("plan.costBreakdown")}</p>
              <ul className="space-y-0.5">
                {a.cost.breakdown.map((b, i) => (
                  <li key={i} className="flex justify-between gap-3">
                    <span>{b.item}</span>
                    <span className="tabular-nums text-zinc-600 dark:text-zinc-400">{formatMoney(b.amount, currency, lang)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {a.successMeasure && (
            <p>
              <span className="font-medium">{t("plan.successMeasure")}: </span>
              {a.successMeasure}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
