import { getReasoningLLM } from "@utils/model-setup";
import { ChatOpenAI } from "@langchain/openai";
import { Tool } from "@langchain/core/tools";
import { createAgent } from "langchain";


export class OrchestratorAgent {
    llmProvider: string; 
    llm_model: string;
    temperature: number;
    llm: ChatOpenAI | null = null;
    tools: Tool[] = [];
    agent: any = null; // TODO: Type with proper LangGraph agent type


    // constructure method 
    constructor(llmProvider: string, llm_model: string, temperature: number) {
        this.llmProvider = llmProvider;
        this.llm_model = llm_model;
        this.temperature = temperature;

        // setup tools
        this.tools = []; 
    }

    // Initialize agent after LLM is ready
    async initialize(): Promise<void> {
        this.llm = await getReasoningLLM(this.llmProvider, this.llm_model, this.temperature);
        this.agent = createAgent({ model: this.llm, tools: this.tools });
    }

}

export default OrchestratorAgent;