import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SynthesizerAgent } from "./synthesizer";

// A fake model: each community agent answers for its own community; the
// overview call returns a short opening. Records what it was asked.
function fakeAgent(failFor?: string) {
  const calls: { system: string; human: string }[] = [];
  const agent = new SynthesizerAgent("openai", "fake");
  agent.llm = {
    invoke: async (msgs: { content: string }[]) => {
      const system = String(msgs[0].content);
      const human = String(msgs[1].content);
      calls.push({ system, human });
      if (system.includes("You write the OPENING")) return { content: "Water is the shared problem.\n\n| Community | Water |\n|---|---|\n| V1 | dry wells |" };
      const name = /\*\*Community:\*\* (.*)/.exec(human)?.[1] ?? "?";
      if (failFor && name.includes(failFor)) throw new Error("boom");
      return { content: `### ${name}\n**Water:** a long and detailed account for ${name}.` };
    },
  } as never;
  return { agent, calls };
}

function aggregatedFile(ids: string[]): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "synth-")), "agg.md");
  fs.writeFileSync(p, ids.map((id) => `<!-- COMMUNITY_START: ${id} -->\n## relationships\n- ${id} has_problem water_shortage\n<!-- COMMUNITY_END: ${id} -->`).join("\n\n"));
  return p;
}

describe("multi-community answers fan out per community", () => {
  it("gives every community its own agent and keeps every part whole", async () => {
    const { agent, calls } = fakeAgent();
    const ids = ["c1", "c2", "c3", "c4", "c5"];
    const progress: string[] = [];
    const r = await agent.synthesizeAnswer("Which villages have water problems?", aggregatedFile(ids), [], {
      communityIds: [...ids, "c6"],
      labels: { c1: "Village 1", c2: "Village 2", c3: "Village 3", c4: "Village 4", c5: "Village 5", c6: "Village 6" },
    }, (p) => { progress.push(`${p.stage}:${p.done}/${p.total}`); });

    expect(calls.filter((c) => c.human.includes("**Community:**"))).toHaveLength(5);
    expect(calls.filter((c) => c.system.includes("You write the OPENING"))).toHaveLength(1);
    expect(r.answer.startsWith("Water is the shared problem.")).toBe(true);
    expect(r.answer).toContain("## Details by community");
    for (const n of [1, 2, 3, 4, 5]) {
      expect(r.answer).toContain(`### Village ${n}\n`);
      expect(r.answer).toContain(`a long and detailed account for Village ${n}.`);
    }
    // The agent's own repeated heading is dropped, not doubled.
    expect(r.answer.match(/### Village 1\n/g)).toHaveLength(1);
    expect(r.answer).toContain("No information was found in the knowledge base for: Village 6"); // in scope, no data: said once
    expect(progress[0]).toBe("communities:0/5");
    expect(progress).toContain("communities:5/5");
    expect(progress.at(-1)).toBe("overview:5/5");
  });

  it("never drops a community whose agent fails", async () => {
    const { agent } = fakeAgent("Village 2");
    const r = await agent.synthesizeAnswer("ปัญหาน้ำในหมู่บ้านไหนบ้าง", aggregatedFile(["c1", "c2", "c3"]), [], {
      communityIds: ["c1", "c2", "c3"],
      labels: { c1: "Village 1", c2: "Village 2", c3: "Village 3" },
    });
    expect(r.answer).toContain("## รายละเอียดแต่ละชุมชน");
    expect(r.answer).toContain("### Village 2\n");
    expect(r.answer).toContain("(Excerpt of retrieved content)");
  });

  it("drops villages with nothing relevant, names villages readably and gives the opening the registry", async () => {
    const calls: string[] = [];
    const agent = new SynthesizerAgent("openai", "fake");
    agent.llm = {
      invoke: async (msgs: { content: string }[]) => {
        const human = String(msgs[1].content);
        calls.push(human);
        if (String(msgs[0].content).includes("You write the OPENING")) return { content: "Opening." };
        return { content: human.includes("**Community:** หมู่ 2") ? "NO_RELEVANT_INFORMATION" : "Has a water committee." };
      },
    } as never;
    const r = await agent.synthesizeAnswer("Which villages have water committees?", aggregatedFile(["หมู่-1_village1", "หมู่-2_village2", "c3"]), [], {
      communityIds: [],
      labels: { c3: "บ้านปูคาใต้ (หมู่ 6), ต.แม่ปูคา, อ.สันกำแพง, จ.เชียงใหม่", other: "บ้านป่าสักน้อย (หมู่ 3), ต.แม่ปูคา" },
    });
    expect(r.answer).toContain("### หมู่ 1\n");
    expect(r.answer).toContain("### บ้านปูคาใต้ (หมู่ 6)\n");
    expect(r.answer).not.toContain("### หมู่ 2");
    expect(r.answer).toContain("No information was found in the knowledge base for: หมู่ 2");
    const opening = calls.find((c) => c.includes("Registry (authoritative"))!;
    expect(opening).toContain("2 communities: บ้านปูคาใต้ (หมู่ 6), ต.แม่ปูคา, อ.สันกำแพง, จ.เชียงใหม่; บ้านป่าสักน้อย (หมู่ 3)");
  });
});
