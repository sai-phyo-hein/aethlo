import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Archive, Database, ExternalLink, FolderGit2, Globe, Lock, Mail, X } from "lucide-react";

/** Where the person to contact about the project can be reached. */
export const CONTACT_EMAIL = "phyohein.1196@gmail.com";

const APP_URL = "https://www.aethlo.site";

/** The project's deliverables: the app, its source code and the data backups. */
const REPOS = [
  { key: "app", url: "https://github.com/sai-phyo-hein/aethlo" },
  { key: "processing", url: "https://github.com/sai-phyo-hein/kg-processing" },
  { key: "keepAlive", url: "https://github.com/sai-phyo-hein/daily-update-neo-qd" },
] as const;

const BACKUP_URL = "https://huggingface.co/datasets/saiphyohein/aethlo-backups";

const LinkRow = ({ icon, title, hint, url, badge }: { icon: React.ReactNode; title: string; hint?: string; url: string; badge?: React.ReactNode }) => (
  <a
    href={url}
    target="_blank"
    rel="noopener noreferrer"
    className="group flex items-start gap-3 rounded-lg border border-zinc-200 px-3 py-2.5 transition-colors hover:border-[#4bb09a] hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800/60"
  >
    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
      {icon}
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-zinc-900 dark:text-zinc-100">
        {title}
        {badge}
      </span>
      {hint && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{hint}</span>}
      <span className="block break-all text-xs text-[#3a9a85] group-hover:underline dark:text-[#5cc4ad]">
        {url.replace(/^https:\/\//, "")}
      </span>
    </span>
    <ExternalLink className="mt-1 h-3.5 w-3.5 shrink-0 text-zinc-400 group-hover:text-zinc-600 dark:group-hover:text-zinc-300" />
  </a>
);

const Heading = ({ children }: { children: React.ReactNode }) => (
  <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{children}</h3>
);

/** Admin menu → Project backups: links to the app, source code and data backups. */
export const ProjectBackupsDialog = ({ onClose }: { onClose: () => void }) => {
  const { t } = useTranslation();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-backups-title"
        className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-200 px-5 py-3 dark:border-zinc-700">
          <h2 id="project-backups-title" className="flex items-center gap-2 text-base font-semibold text-zinc-900 dark:text-zinc-100">
            <Archive className="h-4 w-4 text-cyan-300" />
            {t("backups.title")}
          </h2>
          <button
            onClick={onClose}
            aria-label={t("backups.close")}
            className="text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <p className="text-sm text-zinc-600 dark:text-zinc-300">{t("backups.intro")}</p>

          <section>
            <Heading>{t("backups.application")}</Heading>
            <LinkRow icon={<Globe className="h-4 w-4" />} title={t("backups.appLink")} url={APP_URL} />
            <dl className="mt-2.5 space-y-1 rounded-lg bg-zinc-50 px-3 py-2.5 text-sm dark:bg-zinc-800/50">
              <div>
                <dt className="inline font-semibold italic text-zinc-900 dark:text-zinc-100">Aeth- </dt>
                <dd className="inline italic text-zinc-600 dark:text-zinc-300">{t("backups.nameAeth")}</dd>
              </div>
              <div>
                <dt className="inline font-semibold italic text-zinc-900 dark:text-zinc-100">-lo </dt>
                <dd className="inline italic text-zinc-600 dark:text-zinc-300">{t("backups.nameLo")}</dd>
              </div>
            </dl>
          </section>

          <section>
            <Heading>{t("backups.sourceCode")}</Heading>
            <div className="space-y-2">
              {REPOS.map((r) => (
                <LinkRow
                  key={r.key}
                  icon={<FolderGit2 className="h-4 w-4" />}
                  title={t(`backups.repos.${r.key}.title`)}
                  hint={t(`backups.repos.${r.key}.hint`)}
                  url={r.url}
                />
              ))}
            </div>
          </section>

          <section>
            <Heading>{t("backups.dataBackups")}</Heading>
            <LinkRow
              icon={<Database className="h-4 w-4" />}
              title={t("backups.dataset")}
              hint={t("backups.datasetHint")}
              url={BACKUP_URL}
              badge={
                <span className="inline-flex items-center gap-0.5 rounded px-1.5 py-px text-[10px] font-medium uppercase tracking-wide bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
                  <Lock className="h-2.5 w-2.5" />
                  {t("backups.gated")}
                </span>
              }
            />
          </section>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 border-t border-zinc-200 bg-zinc-50/60 px-5 py-3 text-xs text-zinc-500 dark:border-zinc-700 dark:bg-zinc-800/30 dark:text-zinc-400">
          <Mail className="h-3.5 w-3.5" />
          <span>{t("backups.contact")}</span>
          <a href={`mailto:${CONTACT_EMAIL}`} className="font-medium text-[#3a9a85] hover:underline dark:text-[#5cc4ad]">
            {CONTACT_EMAIL}
          </a>
        </div>
      </div>
    </div>
  );
};
