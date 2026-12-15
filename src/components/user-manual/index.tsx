import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, ChevronDown, ChevronLeft, ChevronRight, Info, Lightbulb, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuthUser } from "@/contexts/AuthUserContext";
import { MANUAL_SECTIONS, manualImageUrl, type ManualSection } from "./sections";

interface SectionText {
  title: string;
  intro: string;
  steps?: string[];
  tips?: string[];
  captions?: string[];
}

/** Turns **bold** in the manual text into <strong> (button and menu names). */
const Rich = ({ text }: { text: string }) => (
  <>
    {text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
      part.startsWith("**") && part.endsWith("**") ? (
        <strong key={i} className="font-semibold text-zinc-900 dark:text-zinc-100">
          {part.slice(2, -2)}
        </strong>
      ) : (
        <span key={i}>{part}</span>
      )
    )}
  </>
);

/** A screenshot: the reader's language first, English if that one is missing. Click to enlarge. */
const Shot = ({
  lang,
  image,
  alt,
  caption,
  onZoom,
}: {
  lang: string;
  image: string;
  alt: string;
  caption?: string;
  onZoom: (src: string, alt: string) => void;
}) => {
  const primary = manualImageUrl(lang, image);
  const fallback = manualImageUrl("en", image);
  // The picture that failed to load, so a language switch tries again.
  const [failed, setFailed] = useState<string | null>(null);
  const src = failed === primary ? fallback : primary;
  return (
    <figure className="m-0">
      <button
        type="button"
        onClick={() => onZoom(src, alt)}
        className="block w-full overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50 transition-shadow hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 dark:border-zinc-700 dark:bg-zinc-800 cursor-zoom-in"
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          onError={() => src !== fallback && setFailed(primary)}
          className="block h-auto w-full"
        />
      </button>
      {caption && (
        <figcaption className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
          <Rich text={caption} />
        </figcaption>
      )}
    </figure>
  );
};

/**
 * The user manual: a list of chapters on the left (a drop-down on phones) and
 * the open chapter, with its screenshots, on the right.
 */
export const UserManualDialog = ({ onClose }: { onClose: () => void }) => {
  const { t, i18n } = useTranslation();
  const user = useAuthUser();
  const lang = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const sections = useMemo<ManualSection[]>(
    () => MANUAL_SECTIONS.filter((s) => !s.adminOnly || user?.isAdmin),
    [user?.isAdmin]
  );
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const section = sections[Math.min(index, sections.length - 1)];
  const text = t(`manual.sections.${section.id}`, { returnObjects: true }) as SectionText;
  const titleOf = (s: ManualSection) => t(`manual.sections.${s.id}.title`);

  // A new chapter starts at its top.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [index]);

  // Escape closes the enlarged picture first, then the manual; arrows turn pages.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (zoom) setZoom(null);
        else onClose();
        return;
      }
      if (zoom) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "ArrowRight") setIndex((i) => Math.min(i + 1, sections.length - 1));
      if (e.key === "ArrowLeft") setIndex((i) => Math.max(i - 1, 0));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom, onClose, sections.length]);

  const navBtn =
    "flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:text-zinc-300 dark:hover:bg-zinc-800";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-manual-title"
        className="flex flex-col bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl border border-zinc-200 dark:border-zinc-700 overflow-hidden w-full max-w-5xl h-[92vh] sm:h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3 border-b border-zinc-200 dark:border-zinc-700 shrink-0">
          <h2
            id="user-manual-title"
            className="flex items-center gap-2 text-base font-semibold text-zinc-900 dark:text-zinc-100"
          >
            <BookOpen className="h-4 w-4 text-cyan-300" />
            {t("manual.title")}
          </h2>
          <button
            onClick={onClose}
            aria-label={t("manual.close")}
            className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Contents: a side list on wide screens */}
          <nav
            aria-label={t("manual.contents")}
            className="hidden md:flex w-60 shrink-0 flex-col overflow-y-auto border-r border-zinc-200 bg-zinc-50/60 p-2 dark:border-zinc-700 dark:bg-zinc-800/30"
          >
            <div className="px-2 pb-1.5 pt-1 text-[11px] font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              {t("manual.contents")}
            </div>
            {sections.map((s, i) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setIndex(i)}
                aria-current={i === index ? "page" : undefined}
                className={`flex items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors ${
                  i === index
                    ? "bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200 dark:bg-zinc-800 dark:text-zinc-100 dark:ring-zinc-700"
                    : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                }`}
              >
                <span className="w-5 shrink-0 text-right tabular-nums text-xs leading-5 text-zinc-400">{i + 1}</span>
                <span className="flex-1">{titleOf(s)}</span>
                {s.adminOnly && (
                  <span className="mt-0.5 shrink-0 rounded px-1 py-px text-[9px] font-medium uppercase tracking-wide bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
                    {t("manual.adminOnly")}
                  </span>
                )}
              </button>
            ))}
          </nav>

          {/* Contents: a drop-down on phones */}
          <div className="md:hidden shrink-0 border-b border-zinc-200 px-3 py-2 dark:border-zinc-700">
            <div className="relative">
              <select
                value={index}
                onChange={(e) => setIndex(Number(e.target.value))}
                aria-label={t("manual.contents")}
                className="h-9 w-full appearance-none rounded-lg border border-zinc-200 bg-white pl-2.5 pr-8 text-sm text-zinc-900 outline-none focus:border-cyan-300 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                {sections.map((s, i) => (
                  <option key={s.id} value={i}>
                    {i + 1}. {titleOf(s)}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            </div>
          </div>

          {/* The open chapter */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div ref={bodyRef} className="flex-1 overflow-y-auto px-4 py-5 sm:px-7 sm:py-6">
              <article className="mx-auto max-w-3xl">
                <div className="text-xs font-medium text-[#3a9a85] dark:text-[#5cc4ad]">
                  {t("manual.chapter", { n: index + 1, total: sections.length })}
                </div>
                <h3 className="mt-1 text-xl font-semibold text-zinc-900 dark:text-zinc-100">{text.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
                  <Rich text={text.intro} />
                </p>

                {Array.isArray(text.steps) && text.steps.length > 0 && (
                  <ol className="mt-4 space-y-2">
                    {text.steps.map((step, i) => (
                      <li key={i} className="flex gap-3 text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-cyan-100 text-[11px] font-semibold text-cyan-800 dark:bg-cyan-400/15 dark:text-cyan-200 mt-0.5">
                          {i + 1}
                        </span>
                        <span className="flex-1">
                          <Rich text={step} />
                        </span>
                      </li>
                    ))}
                  </ol>
                )}

                <div className="mt-5 space-y-5">
                  {section.images.map((image, i) => (
                    <Shot
                      key={image}
                      lang={lang}
                      image={image}
                      alt={t("manual.imageAlt", { title: text.title, n: i + 1 })}
                      caption={text.captions?.[i]}
                      onZoom={(src, alt) => setZoom({ src, alt })}
                    />
                  ))}
                </div>

                {Array.isArray(text.tips) && text.tips.length > 0 && (
                  <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-500/30 dark:bg-amber-500/10">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                      <Lightbulb className="h-3.5 w-3.5" />
                      {t("manual.tips")}
                    </div>
                    <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                      {text.tips.map((tip, i) => (
                        <li key={i}>
                          <Rich text={tip} />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </article>
            </div>

            {/* Previous / next */}
            <div className="flex items-center justify-between gap-2 border-t border-zinc-200 px-3 py-2 sm:px-5 dark:border-zinc-700 shrink-0">
              <button type="button" className={navBtn} disabled={index === 0} onClick={() => setIndex(index - 1)}>
                <ChevronLeft className="h-4 w-4" />
                <span className="max-w-[9rem] truncate sm:max-w-[16rem]">
                  {index > 0 ? titleOf(sections[index - 1]) : t("manual.prev")}
                </span>
              </button>
              <span className="hidden text-xs tabular-nums text-zinc-400 sm:inline">
                {index + 1} / {sections.length}
              </span>
              <button
                type="button"
                className={navBtn}
                disabled={index === sections.length - 1}
                onClick={() => setIndex(index + 1)}
              >
                <span className="max-w-[9rem] truncate sm:max-w-[16rem]">
                  {index < sections.length - 1 ? titleOf(sections[index + 1]) : t("manual.next")}
                </span>
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Enlarged screenshot */}
      {zoom && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-3 sm:p-8 cursor-zoom-out"
          onClick={(e) => {
            e.stopPropagation();
            setZoom(null);
          }}
        >
          <img src={zoom.src} alt={zoom.alt} className="max-h-full max-w-full rounded-lg shadow-2xl" />
          <button
            type="button"
            aria-label={t("manual.close")}
            className="absolute right-3 top-3 rounded-full bg-black/50 p-1.5 text-white hover:bg-black/70"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      )}
    </div>
  );
};

/** The (i) button in the top bar that opens the user manual. */
export const UserManualButton = () => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => setOpen(true)}
        size="icon"
        variant="ghost"
        aria-label={t("manual.open")}
        title={t("manual.open")}
        className="h-9 w-9 hover:bg-zinc-100 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        <Info className="h-4 w-4" />
      </Button>
      {open && <UserManualDialog onClose={() => setOpen(false)} />}
    </>
  );
};
