import { create } from "zustand";

interface ChatState {
    chatProcessing: boolean;
    setChatProcessing: (processing: boolean) => void;
}

export const useChatStore = create<ChatState>((set) => ({
    chatProcessing: false,
    setChatProcessing: (processing) => set({ chatProcessing: processing }),
}));