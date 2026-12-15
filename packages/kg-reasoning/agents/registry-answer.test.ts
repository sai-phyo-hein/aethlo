import { describe, it, expect } from "vitest";
import { registryTable } from "./registry-answer";

describe("registryTable", () => {
    it("lists every community once, ordered by moo", () => {
        const t = registryTable([
            { unique_id: "b", village_name: "บ้านปูคาใต้", moo: "6", subdistrict: "แม่ปูคา", district: "สันกำแพง", province: "เชียงใหม่" },
            { unique_id: "a", village_name: "บ้านป่าสักน้อย", moo: "3", subdistrict: "แม่ปูคา", district: "", province: "" },
        ]);
        const rows = t.split("\n").slice(2);
        expect(rows).toHaveLength(2);
        expect(rows[0]).toContain("บ้านป่าสักน้อย | 3 | แม่ปูคา | — | —");
        expect(rows[1]).toContain("| 2 | บ้านปูคาใต้ | 6 |");
    });
});
