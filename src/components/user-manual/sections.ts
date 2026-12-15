/**
 * The chapters of the in-app user manual, in reading order. The words live in
 * public/locales/{en,th}/translation.json under manual.sections.<id>; the
 * screenshots live in public/manual/<lang>/<image>.webp, one set per language,
 * so the Thai manual shows the Thai screens. A missing Thai picture falls back
 * to the English one. The English set uses stills from the screen recordings
 * of the app where they show the step.
 */
export interface ManualSection {
  id: string;
  /** Screenshot file names (without .png), shown in this order. */
  images: string[];
  /** Shown only to admins (Manage Users, Project backups). */
  adminOnly?: boolean;
}

export const MANUAL_SECTIONS: ManualSection[] = [
  { id: "signIn", images: ["sign-in", "sign-in-code"] },
  { id: "layout", images: ["main-screen"] },
  { id: "startChat", images: ["starter-cards"] },
  { id: "ask", images: ["thinking", "answer"] },
  { id: "evidence", images: ["evidence"] },
  { id: "stopRetry", images: ["stopped"] },
  { id: "planMode", images: ["mode-menu", "plan-confirm", "plan"] },
  { id: "editPlan", images: ["plan-editor", "edit-with-ai"] },
  { id: "exportPlan", images: ["plan-export"] },
  { id: "chats", images: ["chats"] },
  { id: "settings", images: ["account-menu"] },
  { id: "phone", images: ["phone-chat", "phone-plan"] },
  { id: "manageUsers", images: ["manage-users", "ses-email"], adminOnly: true },
  { id: "projectBackups", images: ["project-backups"], adminOnly: true },
];

/** Screenshot URL for a language; English is the fallback. */
export const manualImageUrl = (lang: string, image: string) =>
  `/manual/${lang === "th" ? "th" : "en"}/${image}.webp`;
