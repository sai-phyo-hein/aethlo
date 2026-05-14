import { Button } from "@/components/ui/button";
import { MessageSquare } from "lucide-react";

interface Session {
  id: string;
  title: string;
  timestamp: string;
}

interface SessionItemProps {
  session: Session;
  isSelected: boolean;
  onSelect: (id: string) => void;
}

export const SessionItem = ({ session, isSelected, onSelect }: SessionItemProps) => {
  return (
    <Button
      key={session.id}
      variant="ghost"
      className={`flex items-center gap-3 px-3 py-2.5 text-left transition-all rounded-lg cursor-pointer justify-start h-auto group ${
        isSelected
          ? "bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-white"
          : "hover:bg-zinc-200 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      }`}
      onClick={() => onSelect(session.id)}
      title={session.title}
    >
      <MessageSquare className="h-4 w-4 flex-shrink-0" />
      <div className="flex flex-col flex-1 min-w-0">
        <p className="text-sm overflow-hidden text-ellipsis whitespace-nowrap">
          {session.title}
        </p>
        <p className="text-xs overflow-hidden text-ellipsis whitespace-nowrap text-zinc-500">
          {session.timestamp}
        </p>
      </div>
    </Button>
  );
};
