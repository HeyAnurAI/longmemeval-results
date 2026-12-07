/**
 * Grades a run's answers again with the same judge, to see how far a grade moves.
 *
 *   node evals/longmemeval/rejudge.ts <run.jsonl> <way> [ids.json|-] [grades, default 3] [labels-out.json]
 */
import { readFile, writeFile } from "node:fs/promises";
import { connect } from "./agent.ts";
import { checkPrompt, GRADES, majority } from "./judge.ts";

type Answer = {
  kind: string;
  way: string;
  id: string;
  type: string;
  question: string;
  answer: unknown;
  hypothesis: string;
  label: boolean;
};

const [file, way, idsFile, gradesArg, out] = process.argv.slice(2);
const grades = Number(gradesArg ?? GRADES);
if (!file || !way) throw new Error("Give <run.jsonl> <way> [ids.json].");
const ids =
  idsFile && idsFile !== "-"
    ? new Set(JSON.parse(await readFile(idsFile, "utf8")) as string[])
    : null;
const rows = (await readFile(file, "utf8"))
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Answer)
  .filter((r) => r.kind === "answer" && r.way === way && (!ids || ids.has(r.id)));

const judge = await connect("sonnet", /^$/);
let flips = 0;
const labels: Record<string, boolean> = {};
let right = 0;
await Promise.all(
  Array.from({ length: 4 }, async (_, w) => {
    for (let i = w; i < rows.length; i += 4) {
      const r = rows[i];
      if (!r) continue;
      const prompt = checkPrompt(
        r.type,
        r.question,
        String(r.answer),
        r.hypothesis,
        r.id.endsWith("_abs"),
      );
      const replies = await Promise.all(
        Array.from({ length: grades }, async () => {
          const chat = await judge.session(null, []);
          const { reply } = await chat.ask(prompt);
          await chat.end();
          return reply;
        }),
      );
      const label = majority(replies);
      labels[r.id] = label;
      if (label) right++;
      if (label !== r.label) {
        flips++;
        process.stdout.write(`flip ${r.id} ${r.type}: ${String(r.label)} -> ${String(label)}\n`);
      }
    }
  }),
);
process.stdout.write(
  `${way}: ${String(right)}/${String(rows.length)} on regrade, ${String(flips)} flips\n`,
);
if (out) await writeFile(out, JSON.stringify(labels));
judge.close();
