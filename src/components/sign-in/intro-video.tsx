import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { PlayCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";

type VideoLang = "en" | "th";

/** Public bucket the intro videos are served from (sst output introVideoBaseUrl). */
const BASE_URL = (import.meta.env.VITE_INTRO_VIDEO_BASE_URL ?? "").replace(/\/+$/, "");

/** The intro video for a language: intro/aethlo-intro-<lang>.mp4 in the bucket. */
const introVideoUrl = (lang: VideoLang) => `${BASE_URL}/intro/aethlo-intro-${lang}.mp4`;

const VideoDialog = ({ onClose }: { onClose: () => void }) => {
  const { t, i18n } = useTranslation();
  const [lang, setLang] = useState<VideoLang>(i18n.language?.startsWith("en") ? "en" : "th");
  const [failed, setFailed] = useState<VideoLang | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const langButton = (l: VideoLang, label: string) => (
    <button
      type="button"
      onClick={() => setLang(l)}
      aria-pressed={lang === l}
      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
        lang === l
          ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-100"
          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-6" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="intro-video-title"
        className="w-full max-w-4xl overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-2.5 dark:border-zinc-700">
          <h2 id="intro-video-title" className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            <PlayCircle className="h-4 w-4 text-[#4bb09a]" />
            {t("auth.video.title")}
          </h2>
          <div className="flex items-center gap-2">
            <div role="group" aria-label={t("auth.video.language")} className="flex rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800">
              {langButton("th", "ไทย")}
              {langButton("en", "English")}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("auth.video.close")}
              title={t("auth.video.close")}
              className="text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className="relative aspect-video w-full bg-black">
          {failed === lang ? (
            <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-zinc-300">
              {t("auth.video.error")}
            </p>
          ) : (
            <video
              key={lang}
              src={introVideoUrl(lang)}
              controls
              autoPlay
              playsInline
              preload="metadata"
              onError={() => setFailed(lang)}
              className="h-full w-full"
            />
          )}
        </div>
      </div>
    </div>
  );
};

/** "Watch the intro video" on the sign-in page; plays before sign-in. Hidden when no bucket is set. */
export const IntroVideoButton = ({ className = "" }: { className?: string }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!BASE_URL) return null;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => setOpen(true)}
        className={`gap-2 rounded-full border-[#4bb09a]/50 text-[#2f8f7b] hover:bg-[#4bb09a]/10 hover:text-[#2f8f7b] dark:border-[#4bb09a]/50 dark:bg-transparent dark:text-[#5cc4ad] dark:hover:bg-[#4bb09a]/15 ${className}`}
      >
        <PlayCircle className="h-4 w-4" />
        {t("auth.video.watch")}
      </Button>
      {open && <VideoDialog onClose={() => setOpen(false)} />}
    </>
  );
};
