/**
 * Picks questions out of a LongMemEval file too big to parse whole
 * (longmemeval_m_cleaned.json is 2.7 GB, past Node's longest string):
 * streams it and keeps the questions whose IDs are asked for.
 *
 *   node evals/longmemeval/subset.ts <in.json> <ids.json|ids, comma-separated> <out.json>
 */
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

const [input, idsArg, output] = process.argv.slice(2);
if (!input || !idsArg || !output) throw new Error("Give <in.json> <ids> <out.json>.");
const ids = new Set(
  idsArg.endsWith(".json")
    ? (JSON.parse(await readFile(idsArg, "utf8")) as string[])
    : idsArg.split(","),
);

const OPEN = 0x7b;
const CLOSE = 0x7d;
const QUOTE = 0x22;
const SLASH = 0x5c;

const kept: unknown[] = [];
let depth = 0;
let inString = false;
let escaped = false;
let parts: Buffer[] = [];
for await (const chunk of createReadStream(input) as AsyncIterable<Buffer>) {
  let start = depth >= 1 ? 0 : -1;
  for (let i = 0; i < chunk.length; i++) {
    const c = chunk[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === SLASH) escaped = true;
      else if (c === QUOTE) inString = false;
      continue;
    }
    if (c === QUOTE) inString = true;
    else if (c === OPEN) {
      if (depth === 0) start = i;
      depth++;
    } else if (c === CLOSE) {
      depth--;
      if (depth === 0) {
        parts.push(chunk.subarray(start, i + 1));
        const text = Buffer.concat(parts).toString("utf8");
        parts = [];
        start = -1;
        const id = /"question_id"\s*:\s*"([^"]+)"/.exec(text)?.[1];
        if (id && ids.has(id)) kept.push(JSON.parse(text));
      }
    }
  }
  if (depth >= 1 && start >= 0) parts.push(chunk.subarray(start));
}
await writeFile(output, JSON.stringify(kept));
process.stdout.write(
  `Kept ${String(kept.length)} of ${String(ids.size)} asked for, in ${output}\n`,
);
