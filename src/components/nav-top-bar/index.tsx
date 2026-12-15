import { Button } from "@/components/ui/button";
import { Moon, Sun } from "lucide-react";
import { useTheme } from "../../contexts/ThemeContext";
import { LanguageSwitcher } from "./language-switcher";
import { AdminSettings } from "./admin-settings";
import { UserMenu } from "./user-menu";
import { useTranslation } from "react-i18next";
import { useAuthUser } from "@/contexts/AuthUserContext";
import { UserManualButton } from "@/components/user-manual";

export const NavTopBar = () => {
  const { theme, toggleTheme } = useTheme();
  const user = useAuthUser();
  const { t } = useTranslation();

  return (
    <nav className="flex flex-row items-center justify-between px-4 py-3 w-full border-b bg-white border-zinc-200 dark:bg-zinc-900 dark:border-zinc-800">
      <div className="flex items-baseline">
        <img src="/logo.svg" alt="Aethlo Logo" className="h-6 w-6 mb-0.5" />
        <h1 className="text-xl font-bold flex-shrink-0 text-cyan-300 leading-none -ml-0.5">
          ethlo
        </h1>
      </div>

      <div className="flex items-center gap-2">
        {/* The user manual, with screenshots. */}
        <UserManualButton />
        <Button
          onClick={toggleTheme}
          size="icon"
          variant="ghost"
          aria-label={theme === "light" ? t("auth.darkMode") : t("auth.lightMode")}
          title={theme === "light" ? t("auth.darkMode") : t("auth.lightMode")}
          className="h-9 w-9 hover:bg-zinc-100 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          {theme === "light" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
        </Button>
        <LanguageSwitcher />
        {/* Admins only: settings menu with "Manage Users". */}
        {user?.isAdmin && <AdminSettings />}
        {/* Right-most: account email and Log out. */}
        <UserMenu />
      </div>
    </nav>
  );
};