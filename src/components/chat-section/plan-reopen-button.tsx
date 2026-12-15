import { useTranslation } from "react-i18next";
import { ClipboardList, Loader2 } from "lucide-react";
import { useChatStore } from "@/store/useChatStore";

/**
 * A small "Community plan" chip above the chat input while the session has a
 * plan (or one is being drafted) and the plan panel is closed. On a phone it
 * is the way to the plan sheet, which never pops open by itself there.
 */
export const PlanReopenButton = () => {
  const { t } = useTranslation();
  const plan = useChatStore((s) => s.plan);
  const planStatus = useChatStore((s) => s.planStatus);
  const planOpen = useChatStore((s) => s.planOpen);
  const setPlanOpen = useChatStore((s) => s.setPlanOpen);
  const drafting = planStatus === "drafting";

  if (planOpen || (!plan && !drafting)) return null;

  return (
    <div className="mx-auto mb-2 flex max-w-3xl">
      <button
        type="button"
        onClick={() => setPlanOpen(true)}
        className="flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-800 shadow-sm hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300 dark:hover:bg-amber-500/20"
      >
        {drafting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ClipboardList className="h-3.5 w-3.5" />}
        {drafting ? (plan ? t("plan.revising") : t("plan.drafting")) : t("plan.panelTitle")}
        {plan && !drafting && <span className="font-normal opacity-70">{t("plan.version", { n: plan.version })}</span>}
      </button>
    </div>
  );
};
