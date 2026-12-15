import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  ClipboardList,
  Download,
  FileDown,
  FileText,
  Loader2,
  PencilLine,
  Printer,
  Sparkles,
  X,
} from "lucide-react";
import { useChatStore, PLAN_WIDTH_DEFAULT, PLAN_WIDTH_MIN } from "@/store/useChatStore";
import { useMediaQuery, MOBILE_QUERY, WIDE_QUERY } from "@/hooks/useMediaQuery";
import type { CommunityPlan } from "@/types/plan";
import { downloadText, planFileName, planToMarkdown, planToPrintableHtml, printHtml } from "./plan-format";
import { downloadPlanPdf } from "./plan-pdf";
import { finishDraft, toDraft, type PlanDraft } from "./plan-edit";
import { PlanEditor } from "./plan-editor";
import { PlanBody } from "./plan-view";

const scrollbar =
  "[&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-300/60 dark:[&::-webkit-scrollbar-thumb]:bg-zinc-700/60";

const headerBtn =
  "rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";

// The chat keeps at least this much room beside the panel.
const CHAT_MIN_WIDTH = 360;
const KEY_STEP = 24;

// Phone sheet: height in % of the screen; dragged below CLOSE it closes.
const SHEET_DEFAULT = 88;
const SHEET_MIN = 40;
const SHEET_MAX = 96;
const SHEET_CLOSE = 32;

type Layout = "inline" | "drawer" | "sheet";

/**
 * The Community Plan panel (Plan mode's artifact).
 *
 * - Wide screens (lg+): beside the chat. Drag its left edge to resize; the
 *   width is remembered. Double-click the edge to reset it.
 * - Tablets (md–lg): a drawer over the chat from the right, also resizable.
 * - Phones: a bottom sheet over the chat with a grab bar: drag it up or down
 *   to resize, or down to close.
 *
 * The plan can be edited by hand (pencil: a form for every field, saved as a
 * new version) or through the chat (sparkles: switches the chat to Edit plan
 * mode). It downloads as PDF or Markdown, or prints.
 */
export const PlanPanel = () => {
  const { t, i18n } = useTranslation();
  const plan = useChatStore((s) => s.plan);
  const planStatus = useChatStore((s) => s.planStatus);
  const planSaveStatus = useChatStore((s) => s.planSaveStatus);
  const planOpen = useChatStore((s) => s.planOpen);
  const setPlanOpen = useChatStore((s) => s.setPlanOpen);
  const planWidth = useChatStore((s) => s.planWidth);
  const setPlanWidth = useChatStore((s) => s.setPlanWidth);
  const saveEditedPlan = useChatStore((s) => s.saveEditedPlan);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const lang = i18n.language?.startsWith("th") ? "th" : "en";

  const isMobile = useMediaQuery(MOBILE_QUERY);
  const isWide = useMediaQuery(WIDE_QUERY);
  const layout: Layout = isMobile ? "sheet" : isWide ? "inline" : "drawer";

  const asideRef = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const [sheetHeight, setSheetHeight] = useState(SHEET_DEFAULT);

  // Hand editing: a draft of the plan, and the plan it started from.
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [draftBase, setDraftBase] = useState<CommunityPlan | null>(null);
  const [draftError, setDraftError] = useState(false);
  const editing = !!draft;

  // Another session drops an unsaved draft (adjusted during render).
  const [draftSession, setDraftSession] = useState(currentSessionId);
  if (draftSession !== currentSessionId) {
    setDraftSession(currentSessionId);
    setDraft(null);
    setDraftBase(null);
  }

  // ---- width -------------------------------------------------------------
  // Room the panel may take: the chat row (beside the chat) or the window.
  const [room, setRoom] = useState(() => window.innerWidth);
  useEffect(() => {
    if (!planOpen) return;
    const row = layout === "inline" ? asideRef.current?.parentElement : null;
    const measure = () => setRoom(row ? row.clientWidth : window.innerWidth);
    measure();
    window.addEventListener("resize", measure);
    const ro = row && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (row) ro?.observe(row);
    return () => {
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [planOpen, layout]);
  const maxWidth = Math.max(PLAN_WIDTH_MIN, layout === "inline" ? room - CHAT_MIN_WIDTH : room - 48);
  const clampWidth = useCallback((w: number) => Math.min(maxWidth, Math.max(PLAN_WIDTH_MIN, w)), [maxWidth]);
  const width = clampWidth(planWidth);

  const onEdgePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const right = asideRef.current?.getBoundingClientRect().right ?? window.innerWidth;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    const onMove = (ev: PointerEvent) => setPlanWidth(clampWidth(right - ev.clientX));
    const onUp = () => {
      setDragging(false);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  };

  const onEdgeKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") setPlanWidth(clampWidth(width + KEY_STEP));
    else if (e.key === "ArrowRight") setPlanWidth(clampWidth(width - KEY_STEP));
    else if (e.key === "Home") setPlanWidth(maxWidth);
    else if (e.key === "End") setPlanWidth(PLAN_WIDTH_MIN);
    else return;
    e.preventDefault();
  };

  // ---- phone sheet -------------------------------------------------------
  const onGrabPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    let h = sheetHeight;
    const onMove = (ev: PointerEvent) => {
      const screenH = window.visualViewport?.height ?? window.innerHeight;
      h = ((screenH - ev.clientY) / screenH) * 100;
      setSheetHeight(Math.min(SHEET_MAX, Math.max(SHEET_CLOSE - 8, h)));
    };
    const onUp = () => {
      setDragging(false);
      if (h < SHEET_CLOSE) {
        setPlanOpen(false);
        setSheetHeight(SHEET_DEFAULT);
      } else setSheetHeight(Math.min(SHEET_MAX, Math.max(SHEET_MIN, h)));
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  };

  // Esc closes the overlay layouts (not while editing: that would lose work).
  useEffect(() => {
    if (!planOpen || layout === "inline" || editing) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPlanOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [planOpen, layout, editing, setPlanOpen]);

  if (!planOpen) return null;

  // ---- actions -----------------------------------------------------------
  const startEditing = () => {
    if (!plan) return;
    setDraft(toDraft(plan));
    setDraftBase(plan);
    setDraftError(false);
  };
  const cancelEditing = () => {
    setDraft(null);
    setDraftBase(null);
  };
  const saveEditing = () => {
    if (!draft) return;
    const edited = finishDraft(draft);
    if (!edited) {
      setDraftError(true);
      return;
    }
    // Saved on top of whatever is current (a newer AI version included).
    if (plan) edited.version = Math.max(edited.version, plan.version + 1);
    void saveEditedPlan(edited);
    setDraft(null);
    setDraftBase(null);
  };
  const editWithAi = () => {
    const s = useChatStore.getState();
    s.setChatMode("edit");
    // On a phone the sheet covers the input: get it out of the way.
    if (layout !== "inline") setPlanOpen(false);
    s.requestChatFocus();
  };

  const busy = planStatus === "drafting";
  const newerArrived = editing && draftBase && plan && plan !== draftBase && plan !== null;

  const header = (
    <header className="flex items-center gap-1 border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
      <ClipboardList className="ml-1 h-4 w-4 shrink-0 text-amber-500" />
      <h2 className="ml-1 min-w-0 flex-1 truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
        {editing ? t("plan.edit.heading") : t("plan.panelTitle")}
        {plan && !editing && <span className="ml-2 text-xs font-normal text-zinc-500">{t("plan.version", { n: plan.version })}</span>}
        {planSaveStatus === "saving" && !editing && (
          <Loader2 className="ml-2 inline h-3 w-3 animate-spin text-zinc-400" aria-label={t("plan.edit.saving")} />
        )}
      </h2>
      {editing ? (
        <>
          <button type="button" onClick={cancelEditing} className="rounded-md px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800">
            {t("plan.edit.cancel")}
          </button>
          <button
            type="button"
            onClick={saveEditing}
            className="flex items-center gap-1 rounded-md bg-[#4bb09a] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[#3d9684]"
          >
            <Check className="h-3.5 w-3.5" />
            {t("plan.edit.save")}
          </button>
        </>
      ) : (
        <>
          {plan && (
            <>
              <button type="button" title={t("plan.edit.manual")} aria-label={t("plan.edit.manual")} onClick={startEditing} disabled={busy} className={headerBtn}>
                <PencilLine className="h-4 w-4" />
              </button>
              <button type="button" title={t("plan.edit.withAi")} aria-label={t("plan.edit.withAi")} onClick={editWithAi} disabled={busy} className={headerBtn}>
                <Sparkles className="h-4 w-4" />
              </button>
              <ExportMenu plan={plan} lang={lang} />
            </>
          )}
          <button type="button" aria-label={t("plan.close")} title={t("plan.close")} onClick={() => setPlanOpen(false)} className={headerBtn}>
            <X className="h-4 w-4" />
          </button>
        </>
      )}
    </header>
  );

  const banners = (
    <>
      {busy && (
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
      {planSaveStatus === "error" && !editing && (
        <div className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">{t("plan.edit.saveError")}</span>
          {plan && (
            <button type="button" className="font-medium underline" onClick={() => void saveEditedPlan(plan)}>
              {t("plan.edit.retry")}
            </button>
          )}
        </div>
      )}
      {newerArrived && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t("plan.edit.newerArrived", { n: plan!.version })}
        </div>
      )}
      {editing && draftError && (
        <div className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t("plan.edit.needsAction")}
        </div>
      )}
    </>
  );

  const body = (
    <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 ${scrollbar}`}>
      {draft ? (
        <PlanEditor draft={draft} onChange={(d) => { setDraft(d); setDraftError(false); }} />
      ) : plan ? (
        <PlanBody plan={plan} lang={lang} />
      ) : (
        <div className="flex h-full flex-col items-center justify-center px-6 text-center">
          <ClipboardList className="mb-3 h-10 w-10 text-zinc-300 dark:text-zinc-600" />
          <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">{t("plan.emptyTitle")}</p>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{t("plan.emptyBody")}</p>
        </div>
      )}
    </div>
  );

  if (layout === "sheet") {
    return (
      <>
        <div className="fixed inset-0 z-40 bg-black/40" onClick={() => !editing && setPlanOpen(false)} aria-hidden="true" />
        <aside
          aria-label={t("plan.panelTitle")}
          role="dialog"
          aria-modal="true"
          // Sized from the visible screen height (--app-height, which shrinks
          // when the keyboard opens) and placed from the top, so the sheet
          // ends at the keyboard while a field in it is being typed into.
          style={{
            top: `calc(var(--app-height, 100dvh) * ${(100 - sheetHeight) / 100})`,
            height: `calc(var(--app-height, 100dvh) * ${sheetHeight / 100})`,
          }}
          className={`fixed inset-x-0 z-50 flex flex-col rounded-t-2xl border-t border-zinc-200 bg-white pb-[env(safe-area-inset-bottom)] shadow-2xl dark:border-zinc-800 dark:bg-zinc-900 ${
            dragging ? "" : "transition-[height,top] duration-200"
          }`}
        >
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={t("plan.resizeSheet")}
            onPointerDown={onGrabPointerDown}
            className="flex shrink-0 cursor-grab touch-none justify-center pb-1 pt-2.5 active:cursor-grabbing"
          >
            <span className="h-1.5 w-10 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          </div>
          {header}
          {banners}
          {body}
        </aside>
      </>
    );
  }

  const edge = (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("plan.resize")}
      title={t("plan.resizeHint")}
      aria-valuemin={PLAN_WIDTH_MIN}
      aria-valuemax={Math.round(maxWidth)}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      onPointerDown={onEdgePointerDown}
      onDoubleClick={() => setPlanWidth(clampWidth(PLAN_WIDTH_DEFAULT))}
      onKeyDown={onEdgeKey}
      className="group absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none focus:outline-none"
    >
      <span
        className={`absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors ${
          dragging ? "bg-[#4bb09a]" : "bg-transparent group-hover:bg-[#4bb09a]/70 group-focus-visible:bg-[#4bb09a]"
        }`}
      />
      <span className="absolute left-1/2 top-1/2 h-8 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-zinc-300 opacity-0 transition-opacity group-hover:opacity-100 dark:bg-zinc-600" />
    </div>
  );

  return (
    <>
      {layout === "drawer" && (
        <div className="fixed inset-0 z-30 bg-black/20" onClick={() => !editing && setPlanOpen(false)} aria-hidden="true" />
      )}
      {/* No text selection or iframe hijack while dragging the edge. */}
      {dragging && <div className="fixed inset-0 z-[60] cursor-col-resize" />}
      <aside
        ref={asideRef}
        aria-label={t("plan.panelTitle")}
        style={{ width }}
        className={`flex flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900 ${
          layout === "inline" ? "relative shrink-0" : "fixed inset-y-0 right-0 z-40 shadow-2xl"
        }`}
      >
        {edge}
        {header}
        {banners}
        {body}
      </aside>
    </>
  );
};

/** Download as PDF or Markdown, or print. */
const ExportMenu = ({ plan, lang }: { plan: CommunityPlan; lang: string }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const pdf = async () => {
    setOpen(false);
    setPdfBusy(true);
    setPdfError(false);
    try {
      await downloadPlanPdf(planToPrintableHtml(plan, t, lang), planFileName(plan, "pdf"));
    } catch (e) {
      console.error("[PlanPanel] PDF export failed:", e);
      setPdfError(true);
    } finally {
      setPdfBusy(false);
    }
  };

  const item = "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-zinc-800 hover:bg-zinc-100 dark:text-zinc-100 dark:hover:bg-zinc-700/60";

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={pdfError ? t("plan.pdfError") : t("plan.export")}
        aria-label={t("plan.export")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={pdfBusy}
        onClick={() => setOpen((o) => !o)}
        className={`${headerBtn} ${pdfError ? "text-red-500 dark:text-red-400" : ""}`}
      >
        {pdfBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-50 mt-1 w-52 rounded-lg border border-zinc-200 bg-white p-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-800">
          <button type="button" role="menuitem" className={item} onClick={() => void pdf()}>
            <FileDown className="h-4 w-4 text-red-500" />
            {t("plan.downloadPdf")}
          </button>
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={() => {
              setOpen(false);
              downloadText(planToMarkdown(plan, t, lang), planFileName(plan, "md"), "text/markdown");
            }}
          >
            <FileText className="h-4 w-4 text-zinc-500" />
            {t("plan.downloadMd")}
          </button>
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={() => {
              setOpen(false);
              printHtml(planToPrintableHtml(plan, t, lang));
            }}
          >
            <Printer className="h-4 w-4 text-zinc-500" />
            {t("plan.print")}
          </button>
        </div>
      )}
    </div>
  );
};
