/**
 * Questions about the set of communities itself ("how many villages are in
 * the kg?", "list the villages", "which sub-district is หมู่ 4 in?") are
 * answered from metadata_registry, the authoritative list of communities in
 * the data, with one short model call and no retrieval. Asking every village
 * instead gives as many partial, disagreeing answers as there are villages.
 */

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { getReasoningLLM } from "../utils/model-setup";
import type { CommunityLocation } from "./location-resolver";

/** The registry as a markdown table, one row per community, ordered by moo. */
export function registryTable(locations: CommunityLocation[]): string {
    const rows = [...locations].sort(
        (a, b) => (Number(a.moo) || 999) - (Number(b.moo) || 999) || a.unique_id.localeCompare(b.unique_id)
    );
    const cell = (s: string) => (s || "—").replace(/\|/g, "/");
    return [
        "| # | Village name | Moo (หมู่) | Sub-district (ตำบล) | District (อำเภอ) | Province (จังหวัด) |",
        "|---|---|---|---|---|---|",
        ...rows.map((l, i) => `| ${i + 1} | ${cell(l.village_name)} | ${cell(l.moo)} | ${cell(l.subdistrict)} | ${cell(l.district)} | ${cell(l.province)} |`),
    ].join("\n");
}

const REGISTRY_ANSWER_SYSTEM_PROMPT = `You answer questions about which communities (villages) this knowledge system has data on: how many there are, their names, moo (หมู่) numbers, and which sub-district, district and province they are in.

You get the registry: the complete, authoritative list of communities in the knowledge base (the "kg", "knowledge graph", "the data" or "the system" all mean this). Answer ONLY from it.

- Give the direct answer first (for a count: the number, in the first sentence).
- Then list the communities the question is about (a short table or list with name and moo, and the location fields that matter for the question).
- If the question asks about all villages in a sub-district/district in general (not just those in the data), say the registry only covers the communities in the knowledge base, which may not be every village there.
- Never guess beyond the registry. Do not mention JSON, IDs, or how the data is stored.
- Respond in the same language as the question (Thai or English).`;

export async function answerFromRegistry(params: {
    question: string;
    locations: CommunityLocation[];
    llmProvider: string;
    llmModel: string;
}): Promise<string> {
    const { question, locations } = params;
    const table = registryTable(locations);
    try {
        const llm = await getReasoningLLM(params.llmProvider, params.llmModel, 0.1);
        const response = await llm.invoke([
            new SystemMessage({ content: REGISTRY_ANSWER_SYSTEM_PROMPT }),
            new HumanMessage({
                content: `**Registry (${locations.length} communities):**\n\n${table}\n\n**Question:** ${question}`,
            }),
        ]);
        const text = typeof response.content === "string" ? response.content.trim() : "";
        if (text) return text;
    } catch (e) {
        console.error("[Registry] Answer call failed, returning the table:", e);
    }
    const thai = /[฀-๿]/.test(question);
    return `${thai ? `ฐานความรู้มีข้อมูลของ ${locations.length} ชุมชน:` : `The knowledge base has data for ${locations.length} communities:`}\n\n${table}`;
}
