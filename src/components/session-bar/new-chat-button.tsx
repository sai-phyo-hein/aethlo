import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Plus } from "lucide-react";
import { useChatStore } from "@/store/useChatStore";

export const NewChatButton = () => {
  const { t } = useTranslation();
  const startNewSession = useChatStore((s) => s.startNewSession);
  return (
    <div className="px-3 py-2">
      <Button
        onClick={startNewSession}
        className="w-full rounded-lg font-medium transition-colors bg-white hover:bg-zinc-100 text-zinc-900 border border-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-white dark:border-zinc-700"
      >
        <Plus className="h-4 w-4 mr-2" />
        {t("sidebar.newChat")}
      </Button>
    </div>
  );
};
