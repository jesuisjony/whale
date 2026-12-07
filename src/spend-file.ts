import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { SpendRow, SpendRowStore } from "./spend.js";

const rowsFile = z.object({
  version: z.literal(1),
  rows: z.record(z.string(), z.object({ usd: z.number().finite().nonnegative(), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), status: z.enum(["reserved", "committed", "released"]), strategyId: z.string(), chainKey: z.string().optional() })),
});

export function fileSpendRows(file: string): SpendRowStore {
  return {
    read() {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
        throw error;
      }
      const parsed = rowsFile.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error(`${file} is not a Whale spend file`);
      return new Map<string, SpendRow>(Object.entries(parsed.data.rows));
    },
    write(rows) {
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, rows: Object.fromEntries(rows) }), { mode: 0o600 });
      renameSync(temporary, file);
    },
  };
}
