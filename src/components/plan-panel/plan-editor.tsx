import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import type { PriorityLevel } from "@/types/plan";
import { newDraftAction, parseNumberList, type DraftAction, type PlanDraft } from "./plan-edit";
import { SectionTitle } from "./plan-view";

// Hand editing of the plan in the plan panel: every field of the plan as a
// form. Works on a draft (see plan-edit.ts); the panel saves or discards it.

const input =
  "w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 placeholder-zinc-400 focus:border-[#4bb09a] focus:outline-none focus:ring-1 focus:ring-[#4bb09a] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:placeholder-zinc-500";
const iconBtn =
  "rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-100";

/** A textarea that grows with its text. */
const AutoText = ({
  value,
  onChange,
  placeholder,
  rows = 2,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
  label: string;
}) => {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      aria-label={label}
      value={value}
      rows={rows}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className={`${input} resize-none leading-relaxed`}
    />
  );
};

const Field = ({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) => (
  <label className={`block ${className}`}>
    <span className="mb-1 block text-[11px] font-medium text-zinc-500 dark:text-zinc-400">{label}</span>
    {children}
  </label>
);

const NumberInput = ({ value, onChange, label }: { value: number; onChange: (n: number) => void; label: string }) => (
  <input
    type="number"
    inputMode="numeric"
    min={0}
    aria-label={label}
    value={Number.isFinite(value) ? value : 0}
    onChange={(e) => onChange(e.target.value === "" ? 0 : Number(e.target.value))}
    className={`${input} tabular-nums`}
  />
);

/** One item per line, edited as text. */
const LinesField = ({ label, items, onChange, hint }: { label: string; items: string[]; onChange: (xs: string[]) => void; hint: string }) => (
  <Field label={label}>
    <AutoText label={label} value={items.join("\n")} onChange={(v) => onChange(v.split("\n"))} placeholder={hint} rows={3} />
  </Field>
);

export const PlanEditor = ({ draft, onChange }: { draft: PlanDraft; onChange: (d: PlanDraft) => void }) => {
  const { t } = useTranslation();
  const set = <K extends keyof PlanDraft>(k: K, v: PlanDraft[K]) => onChange({ ...draft, [k]: v });
  const setAction = (i: number, a: DraftAction) => set("actions", draft.actions.map((x, j) => (j === i ? a : x)));
  const move = (i: number, by: number) => {
    const xs = [...draft.actions];
    const [a] = xs.splice(i, 1);
    xs.splice(i + by, 0, a);
    set("actions", xs);
  };
  // Shown numbers are positions in the list; dependsOn stores stable keys.
  const posOfKey = new Map(draft.actions.map((a, i) => [a.key, i + 1]));
  const keyOfPos = (p: number) => draft.actions[p - 1]?.key;

  const lines = t("plan.edit.onePerLine");

  return (
    <div className="space-y-5 text-sm text-zinc-800 dark:text-zinc-200">
      <section className="space-y-3">
        <Field label={t("plan.edit.title")}>
          <input aria-label={t("plan.edit.title")} value={draft.title} onChange={(e) => set("title", e.target.value)} className={`${input} font-semibold`} />
        </Field>
        <Field label={t("plan.community")}>
          <input aria-label={t("plan.community")} value={draft.community} onChange={(e) => set("community", e.target.value)} className={input} />
        </Field>
        <Field label={t("plan.edit.summary")}>
          <AutoText label={t("plan.edit.summary")} value={draft.summary} onChange={(v) => set("summary", v)} rows={3} />
        </Field>
        <Field label={t("plan.problem")}>
          <AutoText label={t("plan.problem")} value={draft.problem} onChange={(v) => set("problem", v)} />
        </Field>
        <Field label={t("plan.goal")}>
          <AutoText label={t("plan.goal")} value={draft.goal} onChange={(v) => set("goal", v)} />
        </Field>
      </section>

      <section>
        <SectionTitle>{t("plan.priorityOrder")}</SectionTitle>
        <p className="-mt-1 mb-2 text-[11px] text-zinc-500 dark:text-zinc-400">{t("plan.edit.orderHint")}</p>
        <div className="space-y-3">
          {draft.actions.map((a, i) => (
            <div key={a.key} className="rounded-lg border border-zinc-200 dark:border-zinc-700">
              <div className="flex items-center gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-700">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">{a.title || t("plan.edit.untitled")}</span>
                <button type="button" className={iconBtn} disabled={i === 0} onClick={() => move(i, -1)} aria-label={t("plan.edit.moveUp")} title={t("plan.edit.moveUp")}>
                  <ArrowUp className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  className={iconBtn}
                  disabled={i === draft.actions.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label={t("plan.edit.moveDown")}
                  title={t("plan.edit.moveDown")}
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  className={`${iconBtn} hover:text-red-600 dark:hover:text-red-400`}
                  disabled={draft.actions.length === 1}
                  onClick={() => set("actions", draft.actions.filter((_, j) => j !== i))}
                  aria-label={t("plan.edit.removeAction")}
                  title={t("plan.edit.removeAction")}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-3 p-3">
                <Field label={t("plan.action")}>
                  <input aria-label={t("plan.action")} value={a.title} onChange={(e) => setAction(i, { ...a, title: e.target.value })} className={`${input} font-medium`} />
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label={t("plan.priorityLevel")}>
                    <select
                      aria-label={t("plan.priorityLevel")}
                      value={a.priorityLevel}
                      onChange={(e) => setAction(i, { ...a, priorityLevel: e.target.value as PriorityLevel })}
                      className={input}
                    >
                      {(["high", "medium", "low"] as const).map((l) => (
                        <option key={l} value={l}>
                          {t(`plan.level.${l}`)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={t("plan.owner")}>
                    <input aria-label={t("plan.owner")} value={a.owner} onChange={(e) => setAction(i, { ...a, owner: e.target.value })} className={input} />
                  </Field>
                </div>
                <Field label={t("plan.edit.description")}>
                  <AutoText label={t("plan.edit.description")} value={a.description} onChange={(v) => setAction(i, { ...a, description: v })} />
                </Field>
                <Field label={t("plan.why")}>
                  <AutoText label={t("plan.why")} value={a.rationale} onChange={(v) => setAction(i, { ...a, rationale: v })} />
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label={`${t("plan.cost")} ${t("plan.edit.min")}`}>
                    <NumberInput label={`${t("plan.cost")} ${t("plan.edit.min")}`} value={a.cost.min} onChange={(n) => setAction(i, { ...a, cost: { ...a.cost, min: n } })} />
                  </Field>
                  <Field label={`${t("plan.cost")} ${t("plan.edit.max")}`}>
                    <NumberInput label={`${t("plan.cost")} ${t("plan.edit.max")}`} value={a.cost.max} onChange={(n) => setAction(i, { ...a, cost: { ...a.cost, max: n } })} />
                  </Field>
                  <Field label={`${t("plan.edit.weeks")} ${t("plan.edit.min")}`}>
                    <NumberInput
                      label={`${t("plan.edit.weeks")} ${t("plan.edit.min")}`}
                      value={a.durationWeeks.min}
                      onChange={(n) => setAction(i, { ...a, durationWeeks: { ...a.durationWeeks, min: n } })}
                    />
                  </Field>
                  <Field label={`${t("plan.edit.weeks")} ${t("plan.edit.max")}`}>
                    <NumberInput
                      label={`${t("plan.edit.weeks")} ${t("plan.edit.max")}`}
                      value={a.durationWeeks.max}
                      onChange={(n) => setAction(i, { ...a, durationWeeks: { ...a.durationWeeks, max: n } })}
                    />
                  </Field>
                  <Field label={t("plan.edit.startWeek")}>
                    <NumberInput label={t("plan.edit.startWeek")} value={a.startWeek} onChange={(n) => setAction(i, { ...a, startWeek: n })} />
                  </Field>
                  <Field label={t("plan.edit.dependsOn")}>
                    <DependsInput
                      label={t("plan.edit.dependsOn")}
                      positions={a.dependsOn.map((k) => posOfKey.get(k)).filter((p): p is number => !!p)}
                      onChange={(ps) =>
                        setAction(i, { ...a, dependsOn: ps.map(keyOfPos).filter((k): k is number => typeof k === "number" && k !== a.key) })
                      }
                    />
                  </Field>
                </div>
                <LinesField label={t("plan.steps")} hint={lines} items={a.steps} onChange={(steps) => setAction(i, { ...a, steps })} />
                <div>
                  <span className="mb-1 block text-[11px] font-medium text-zinc-500 dark:text-zinc-400">{t("plan.costBreakdown")}</span>
                  <div className="space-y-1.5">
                    {a.cost.breakdown.map((b, j) => (
                      <div key={j} className="flex items-center gap-1.5">
                        <input
                          aria-label={t("plan.edit.costItem")}
                          placeholder={t("plan.edit.costItem")}
                          value={b.item}
                          onChange={(e) =>
                            setAction(i, { ...a, cost: { ...a.cost, breakdown: a.cost.breakdown.map((x, k) => (k === j ? { ...x, item: e.target.value } : x)) } })
                          }
                          className={`${input} min-w-0 flex-1`}
                        />
                        <div className="w-28 shrink-0">
                          <NumberInput
                            label={t("plan.edit.amount")}
                            value={b.amount}
                            onChange={(n) =>
                              setAction(i, { ...a, cost: { ...a.cost, breakdown: a.cost.breakdown.map((x, k) => (k === j ? { ...x, amount: n } : x)) } })
                            }
                          />
                        </div>
                        <button
                          type="button"
                          className={iconBtn}
                          aria-label={t("plan.edit.remove")}
                          onClick={() => setAction(i, { ...a, cost: { ...a.cost, breakdown: a.cost.breakdown.filter((_, k) => k !== j) } })}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    ))}
                    <div className="flex flex-wrap items-center gap-2">
                      <AddButton onClick={() => setAction(i, { ...a, cost: { ...a.cost, breakdown: [...a.cost.breakdown, { item: "", amount: 0 }] } })}>
                        {t("plan.edit.addCostItem")}
                      </AddButton>
                      {a.cost.breakdown.length > 0 && (
                        <button
                          type="button"
                          className="text-[11px] text-[#3d9684] hover:underline dark:text-[#6fd1bb]"
                          onClick={() => {
                            const sum = a.cost.breakdown.reduce((s, b) => s + (Number(b.amount) || 0), 0);
                            setAction(i, { ...a, cost: { ...a.cost, min: sum, max: sum } });
                          }}
                        >
                          {t("plan.edit.useBreakdownSum")}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <Field label={t("plan.successMeasure")}>
                  <AutoText label={t("plan.successMeasure")} value={a.successMeasure} onChange={(v) => setAction(i, { ...a, successMeasure: v })} />
                </Field>
              </div>
            </div>
          ))}
          <AddButton onClick={() => set("actions", [...draft.actions, newDraftAction(draft)])}>{t("plan.edit.addAction")}</AddButton>
        </div>
      </section>

      <section>
        <SectionTitle>{t("plan.risks")}</SectionTitle>
        <div className="space-y-2">
          {draft.risks.map((r, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <div className="min-w-0 flex-1 space-y-1.5">
                <input
                  aria-label={t("plan.edit.risk")}
                  placeholder={t("plan.edit.risk")}
                  value={r.risk}
                  onChange={(e) => set("risks", draft.risks.map((x, j) => (j === i ? { ...x, risk: e.target.value } : x)))}
                  className={`${input} font-medium`}
                />
                <input
                  aria-label={t("plan.edit.mitigation")}
                  placeholder={t("plan.edit.mitigation")}
                  value={r.mitigation}
                  onChange={(e) => set("risks", draft.risks.map((x, j) => (j === i ? { ...x, mitigation: e.target.value } : x)))}
                  className={input}
                />
              </div>
              <button type="button" className={`${iconBtn} mt-1`} aria-label={t("plan.edit.remove")} onClick={() => set("risks", draft.risks.filter((_, j) => j !== i))}>
                <X className="h-4 w-4" />
              </button>
            </div>
          ))}
          <AddButton onClick={() => set("risks", [...draft.risks, { risk: "", mitigation: "" }])}>{t("plan.edit.addRisk")}</AddButton>
        </div>
      </section>

      <LinesField label={t("plan.openQuestions")} hint={lines} items={draft.openQuestions} onChange={(v) => set("openQuestions", v)} />
      <LinesField label={t("plan.assumptions")} hint={lines} items={draft.assumptions} onChange={(v) => set("assumptions", v)} />
      <LinesField label={t("plan.evidence")} hint={lines} items={draft.evidence} onChange={(v) => set("evidence", v)} />
    </div>
  );
};

/** "1, 2": the numbers of the actions this one waits for. Parsed on blur. */
const DependsInput = ({ positions, onChange, label }: { positions: number[]; onChange: (ps: number[]) => void; label: string }) => {
  const shown = positions.join(", ");
  const [text, setText] = useState(shown);
  const [focused, setFocused] = useState(false);
  return (
    <input
      aria-label={label}
      inputMode="numeric"
      placeholder="1, 2"
      value={focused ? text : shown}
      onFocus={() => {
        setText(shown);
        setFocused(true);
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocused(false);
        onChange(parseNumberList(text));
      }}
      className={input}
    />
  );
};

const AddButton = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    className="flex items-center gap-1 rounded-md border border-dashed border-zinc-300 px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:border-[#4bb09a] hover:text-[#3d9684] dark:border-zinc-600 dark:text-zinc-300 dark:hover:border-[#4bb09a] dark:hover:text-[#6fd1bb]"
  >
    <Plus className="h-3.5 w-3.5" />
    {children}
  </button>
);
