import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BadgeCheck, ChevronDown, Loader2, MailWarning, RotateCw, Search, Send, Trash2, UserPlus, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuthUser } from "@/contexts/AuthUserContext";
import {
  userAdminApi,
  UserAdminError,
  type ManagedUser,
  type Role,
  type UserAdminApi,
  type UserAdminErrorCode,
} from "@/services/user-admin";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const errorCode = (e: unknown): UserAdminErrorCode =>
  e instanceof UserAdminError ? e.code : "Unknown";

const byEmail = (a: ManagedUser, b: ManagedUser) => a.email.localeCompare(b.email);

/** Native <select> styled like the app's inputs, with a chevron. */
const Select = ({
  id,
  value,
  onChange,
  children,
  label,
  disabled,
  className = "",
}: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  children: ReactNode;
  label: string;
  disabled?: boolean;
  className?: string;
}) => (
  <div className={`relative ${className}`}>
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label={label}
      disabled={disabled}
      className="h-full w-full appearance-none rounded-lg border border-zinc-200 bg-white pl-2.5 pr-7 text-sm text-zinc-900 outline-none transition-colors focus:border-cyan-300 disabled:cursor-not-allowed disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
    >
      {children}
    </select>
    <ChevronDown className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-zinc-400" />
  </div>
);

/** On/off switch for Active / Disabled. */
const Switch = ({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
      checked ? "bg-cyan-300" : "bg-zinc-300 dark:bg-zinc-600"
    }`}
  >
    <span
      className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
        checked ? "translate-x-4" : "translate-x-0.5"
      }`}
    />
  </button>
);

/**
 * ManageUsersDialog
 *
 * The sign-in whitelist: everyone listed can sign in on the sign-in page with
 * a code sent to their email. Admins can
 *   - add a user (email + role),
 *   - change a user's role (User / Admin),
 *   - disable a user (blocks sign-in and signs them out) or enable them again,
 *   - remove a user (deletes their sign-in; their chat history stays).
 * Nobody can change their own role, disable or remove themselves.
 *
 * Opened from the admin Settings menu in the top bar. `api` is swappable for
 * previews and tests.
 */
/** SES sandbox: whether this person's sign-in code can be delivered yet. */
const EmailStatus = ({
  user,
  resent,
  busy,
  onResend,
}: {
  user: ManagedUser;
  resent: boolean;
  busy: boolean;
  onResend: () => void;
}) => {
  const { t } = useTranslation();
  const v = user.emailVerification;
  if (!v || v === "not_needed") return null;
  if (v === "verified") {
    return (
      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400" title={t("admin.ses.verifiedHint")}>
        <BadgeCheck className="h-3.5 w-3.5" />
        {t("admin.ses.verified")}
      </span>
    );
  }
  const label = v === "pending" ? t("admin.ses.pending") : v === "failed" ? t("admin.ses.failed") : t("admin.ses.missing");
  const tone =
    v === "pending"
      ? "bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:ring-amber-500/30"
      : "bg-red-50 text-red-700 ring-red-200 dark:bg-red-500/10 dark:text-red-300 dark:ring-red-500/30";
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium ring-1 ring-inset ${tone}`}
        title={t("admin.ses.pendingHint")}
      >
        <MailWarning className="h-3 w-3" />
        {label}
      </span>
      {resent ? (
        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{t("admin.ses.resent")}</span>
      ) : (
        <button
          type="button"
          onClick={onResend}
          disabled={busy}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-[#3d9684] hover:underline disabled:opacity-50 dark:text-[#6fd1bb]"
        >
          <Send className="h-3 w-3" />
          {v === "missing" ? t("admin.ses.send") : t("admin.ses.resend")}
        </button>
      )}
    </span>
  );
};

export const ManageUsersDialog = ({
  onClose,
  api = userAdminApi,
}: {
  onClose: () => void;
  api?: UserAdminApi;
}) => {
  const { t } = useTranslation();
  const me = useAuthUser();

  const [users, setUsers] = useState<ManagedUser[] | null>(null); // null = loading
  const [loadError, setLoadError] = useState<UserAdminErrorCode | null>(null);

  // add form
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("user");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<UserAdminErrorCode | null>(null);
  const [justAdded, setJustAdded] = useState<ManagedUser | null>(null);
  const [resent, setResent] = useState<string | null>(null); // username whose link was just resent

  // list filters
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | Role>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "disabled">("all");

  // row actions
  const [busy, setBusy] = useState<string | null>(null); // username being saved
  const [confirming, setConfirming] = useState<string | null>(null); // username to remove
  const [rowError, setRowError] = useState<{ username: string; code: UserAdminErrorCode } | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setUsers(null);
    setLoadError(null);
    try {
      setUsers((await api.listUsers()).sort(byEmail));
    } catch (e) {
      setLoadError(errorCode(e));
    }
  }, [api]);

  useEffect(() => {
    load();
    inputRef.current?.focus();
  }, [load]);

  // Escape closes (first cancels a pending remove confirmation).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirming) setConfirming(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, onClose]);

  const replace = (u: ManagedUser) =>
    setUsers((prev) => (prev ?? []).map((x) => (x.username === u.username ? u : x)));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const value = email.trim().toLowerCase();
    setJustAdded(null);
    if (!EMAIL_RE.test(value)) return setAddError("InvalidEmail");
    if (users?.some((u) => u.email === value)) return setAddError("UserExists");
    setAdding(true);
    setAddError(null);
    try {
      const user = await api.addUser(value, role);
      setUsers((prev) => [...(prev ?? []), user].sort(byEmail));
      setEmail("");
      setRole("user");
      setJustAdded(user);
    } catch (err) {
      setAddError(errorCode(err));
    } finally {
      setAdding(false);
      inputRef.current?.focus();
    }
  };

  /** Runs one row action, with the row's busy and error state. */
  const rowAction = async (username: string, run: () => Promise<void>) => {
    setBusy(username);
    setRowError(null);
    try {
      await run();
    } catch (err) {
      setRowError({ username, code: errorCode(err) });
    } finally {
      setBusy(null);
    }
  };

  const changeRole = (u: ManagedUser, r: Role) =>
    rowAction(u.username, async () => replace(await api.setRole(u.username, r)));

  const changeEnabled = (u: ManagedUser, enabled: boolean) =>
    rowAction(u.username, async () => replace(await api.setEnabled(u.username, enabled)));

  const resend = (u: ManagedUser) =>
    rowAction(u.username, async () => {
      replace(await api.resendVerification(u.username));
      setResent(u.username);
    });

  const remove = (u: ManagedUser) =>
    rowAction(u.username, async () => {
      await api.removeUser(u.username);
      setUsers((prev) => (prev ?? []).filter((x) => x.username !== u.username));
      setConfirming(null);
    });

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (users ?? []).filter(
      (u) =>
        (!q || u.email.toLowerCase().includes(q)) &&
        (roleFilter === "all" || (roleFilter === "admin") === u.isAdmin) &&
        (statusFilter === "all" || (statusFilter === "active") === u.enabled)
    );
  }, [users, query, roleFilter, statusFilter]);

  const counts = useMemo(() => {
    const list = users ?? [];
    return {
      admins: list.filter((u) => u.isAdmin).length,
      disabled: list.filter((u) => !u.enabled).length,
    };
  }, [users]);

  const isMe = (u: ManagedUser) => !!me && (u.username === me.userId || u.email === me.email);

  const labelCls = "block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="manage-users-title"
        className="flex flex-col bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl border border-zinc-200 dark:border-zinc-700 overflow-hidden w-full max-w-3xl max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-200 dark:border-zinc-700 shrink-0">
          <h2
            id="manage-users-title"
            className="flex items-center gap-2 text-base font-semibold text-zinc-900 dark:text-zinc-100"
          >
            <Users className="h-4 w-4 text-cyan-300" />
            {t("admin.title")}
          </h2>
          <button
            onClick={onClose}
            aria-label={t("admin.close")}
            className="text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Add user */}
        <form
          onSubmit={add}
          className="px-5 pt-4 pb-3 border-b border-zinc-200 dark:border-zinc-700 shrink-0 bg-zinc-50/60 dark:bg-zinc-800/30"
        >
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{t("admin.addTitle")}</h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mb-3">{t("admin.intro")}</p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[14rem]">
              <label htmlFor="mu-email" className={labelCls}>
                {t("admin.email")}
              </label>
              <input
                id="mu-email"
                ref={inputRef}
                type="email"
                inputMode="email"
                autoComplete="off"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setAddError(null);
                  setJustAdded(null);
                }}
                placeholder={t("admin.emailPlaceholder")}
                aria-invalid={!!addError}
                className={`w-full h-10 px-3 rounded-lg border bg-white text-sm text-zinc-900 placeholder:text-zinc-400 outline-none transition-colors dark:bg-zinc-800 dark:text-zinc-100 dark:placeholder:text-zinc-500 ${
                  addError
                    ? "border-red-400 focus:border-red-500"
                    : "border-zinc-200 focus:border-cyan-300 dark:border-zinc-700 dark:focus:border-cyan-300"
                }`}
              />
            </div>
            <div className="w-36">
              <label htmlFor="mu-role" className={labelCls}>
                {t("admin.role")}
              </label>
              <Select id="mu-role" value={role} onChange={(v) => setRole(v as Role)} label={t("admin.role")} className="h-10">
                <option value="user">{t("admin.roles.user")}</option>
                <option value="admin">{t("admin.roles.admin")}</option>
              </Select>
            </div>
            <Button
              type="submit"
              disabled={adding || !email.trim()}
              className="h-10 rounded-lg px-4 bg-cyan-300 hover:bg-[#3d9684] text-white gap-1.5 disabled:opacity-50"
            >
              {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
              {adding ? t("admin.adding") : t("admin.add")}
            </Button>
          </div>
          <div className="min-h-[1.25rem] mt-1.5 text-xs" aria-live="polite">
            {addError && <span className="text-red-500">{t(`admin.errors.${addError}`)}</span>}
            {justAdded && !addError && (
              <span className="text-cyan-300 break-words">
                {justAdded.emailVerification === "pending"
                  ? t("admin.addedPending", { email: justAdded.email })
                  : justAdded.emailVerification === "missing"
                    ? t("admin.addedNoLink", { email: justAdded.email })
                    : t("admin.added", { email: justAdded.email })}
              </span>
            )}
          </div>
        </form>

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2 px-5 pt-3 pb-2 shrink-0">
          <span className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400 mr-auto">
            {users
              ? t("admin.summary", { count: users.length, admins: counts.admins, disabled: counts.disabled })
              : t("admin.loading")}
          </span>
          <div className="relative">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-zinc-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("admin.search")}
              aria-label={t("admin.search")}
              className="h-8 w-44 pl-7 pr-2 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-900 outline-none focus:border-cyan-300 dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-100"
            />
          </div>
          <Select
            value={roleFilter}
            onChange={(v) => setRoleFilter(v as "all" | Role)}
            label={t("admin.filterRole")}
            className="h-8 w-32 [&_select]:text-xs"
          >
            <option value="all">{t("admin.allRoles")}</option>
            <option value="admin">{t("admin.roles.admin")}</option>
            <option value="user">{t("admin.roles.user")}</option>
          </Select>
          <Select
            value={statusFilter}
            onChange={(v) => setStatusFilter(v as "all" | "active" | "disabled")}
            label={t("admin.filterStatus")}
            className="h-8 w-32 [&_select]:text-xs"
          >
            <option value="all">{t("admin.allStatuses")}</option>
            <option value="active">{t("admin.active")}</option>
            <option value="disabled">{t("admin.disabled")}</option>
          </Select>
        </div>

        {/* Column headings */}
        <div className="hidden sm:grid grid-cols-[1fr_8.5rem_7.5rem_2.5rem] gap-3 px-5 pb-1 text-[11px] font-medium uppercase tracking-wide text-zinc-400 shrink-0">
          <span>{t("admin.colUser")}</span>
          <span>{t("admin.role")}</span>
          <span>{t("admin.status")}</span>
          <span />
        </div>

        <div className="flex-1 min-h-[10rem] overflow-y-auto px-3 pb-3 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-300/60 dark:[&::-webkit-scrollbar-thumb]:bg-zinc-700/60">
          {loadError ? (
            <div className="flex flex-col items-center justify-center gap-3 h-40 text-sm text-zinc-500 dark:text-zinc-400">
              <span>{t(`admin.errors.${loadError}`)}</span>
              <Button
                variant="ghost"
                onClick={load}
                className="h-8 gap-1.5 text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <RotateCw className="h-3.5 w-3.5" />
                {t("admin.retry")}
              </Button>
            </div>
          ) : !users ? (
            <div className="flex items-center justify-center h-40">
              <Loader2 className="h-6 w-6 text-zinc-400 animate-spin" />
            </div>
          ) : shown.length === 0 ? (
            <div className="flex items-center justify-center h-40 text-sm text-zinc-500 dark:text-zinc-400">
              {users.length === 0 ? t("admin.empty") : t("admin.noMatch")}
            </div>
          ) : (
            <ul className="flex flex-col">
              {shown.map((u) => {
                const mine = isMe(u);
                const saving = busy === u.username;
                const isConfirming = confirming === u.username;
                const err = rowError?.username === u.username ? rowError.code : null;
                return (
                  <li
                    key={u.username}
                    className={`grid grid-cols-[1fr_auto] sm:grid-cols-[1fr_8.5rem_7.5rem_2.5rem] items-center gap-x-3 gap-y-2 px-2 py-2 rounded-xl transition-colors ${
                      isConfirming ? "bg-red-50 dark:bg-red-500/10" : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                    }`}
                  >
                    {/* User */}
                    <div className={`flex items-center gap-3 min-w-0 col-span-2 sm:col-span-1 ${!u.enabled ? "opacity-60" : ""}`}>
                      <div
                        aria-hidden
                        className="h-8 w-8 shrink-0 rounded-full flex items-center justify-center text-sm font-semibold bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                      >
                        {(u.email[0] ?? "?").toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm text-zinc-900 dark:text-zinc-100 break-all">{u.email}</span>
                          {mine && (
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold uppercase tracking-wide bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                              {t("admin.you")}
                            </span>
                          )}
                        </div>
                        {isConfirming ? (
                          <p className="text-xs text-red-600 dark:text-red-400">{t("admin.confirmRemove")}</p>
                        ) : err ? (
                          <p className="text-xs text-red-500">{t(`admin.errors.${err}`)}</p>
                        ) : (
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
                            {u.createdAt && (
                              <span>
                                {t("admin.addedOn", {
                                  date: new Date(u.createdAt).toLocaleDateString(undefined, {
                                    year: "numeric",
                                    month: "short",
                                    day: "numeric",
                                  }),
                                })}
                              </span>
                            )}
                            <EmailStatus
                              user={u}
                              resent={resent === u.username}
                              busy={saving}
                              onResend={() => resend(u)}
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    {isConfirming ? (
                      <div className="flex items-center justify-end gap-1.5 col-span-2 sm:col-span-3">
                        <Button
                          variant="ghost"
                          onClick={() => setConfirming(null)}
                          disabled={saving}
                          className="h-8 px-3 text-xs text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          {t("admin.cancel")}
                        </Button>
                        <Button
                          onClick={() => remove(u)}
                          disabled={saving}
                          className="h-8 px-3 text-xs bg-red-500 hover:bg-red-600 text-white gap-1"
                        >
                          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          {t("admin.remove")}
                        </Button>
                      </div>
                    ) : (
                      <>
                        {/* Role */}
                        <Select
                          value={u.isAdmin ? "admin" : "user"}
                          onChange={(v) => changeRole(u, v as Role)}
                          label={t("admin.roleFor", { email: u.email })}
                          disabled={mine || saving}
                          className="h-8 w-32 sm:w-auto [&_select]:text-xs"
                        >
                          <option value="user">{t("admin.roles.user")}</option>
                          <option value="admin">{t("admin.roles.admin")}</option>
                        </Select>
                        {/* Status */}
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={u.enabled}
                            onChange={(v) => changeEnabled(u, v)}
                            label={t("admin.activeFor", { email: u.email })}
                            disabled={mine || saving}
                          />
                          <span
                            className={`text-xs ${
                              u.enabled ? "text-zinc-700 dark:text-zinc-300" : "text-amber-600 dark:text-amber-400"
                            }`}
                          >
                            {u.enabled ? t("admin.active") : t("admin.disabled")}
                          </span>
                          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />}
                        </div>
                        {/* Remove */}
                        <div className="flex justify-end">
                          {!mine && (
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={() => {
                                setRowError(null);
                                setConfirming(u.username);
                              }}
                              disabled={saving}
                              aria-label={t("admin.removeUser", { email: u.email })}
                              title={t("admin.remove")}
                              className="h-8 w-8 shrink-0 text-zinc-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <p className="px-5 py-2.5 text-[11px] text-zinc-500 dark:text-zinc-400 border-t border-zinc-200 dark:border-zinc-700 shrink-0">
          {t("admin.footnote")}
        </p>
      </div>
    </div>
  );
};
