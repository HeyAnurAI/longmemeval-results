/**
 * LongMemEval_S on Claude Code: each question's ~115k-token chat history,
 * answered two ways, scored with the benchmark's own answer check.
 *
 *   node evals/longmemeval/run.ts --data <longmemeval_s_cleaned.json> [--per-type 5]
 *     [--ids a,b] [--exclude used.txt] [--ways full-context,anur,anur-meaning]
 *     [--model haiku] [--judge sonnet] [--jobs 3]
 *
 * The data: longmemeval_s_cleaned.json from
 * https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned. A sample is
 * fixed: lowest SHA-1 of its ID first, within its kind. --exclude leaves out
 * questions used before, so a new sample is unseen.
 *
 * full-context: the paper's full-history prompt, every session in it.
 * anur: the history as one Anur doc, a section per session (data.ts docOf);
 * the question asked in a thread on its Questions section, which gets the
 * doc's outline and Anur's tools to search and read sections, as the app
 * answers them (section-search.ts, read-section.ts).
 * anur-meaning: the same, with the app's search by meaning (meaning/), whose
 * vectors are kept in results/meaning-store by question.
 * Both get the app's thinking-chat tool list, so Claude Code's own tools cost
 * the same either way. It runs the person's own Claude Code: every run spends
 * their tokens. BENCH_MAX_TOKENS stops it past that many.
 */
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildBundle, buildSectionTree } from "../../packages/core/src/index.ts";
import { THINKING_TOOLS } from "../../packages/desktop/src/agent/thinking-tools.ts";
import {
  searchSections,
  sectionHitsText,
} from "../../packages/desktop/src/main/folder/section-search.ts";
import { AnurSocket } from "../../packages/desktop/src/main/threads/anur-socket.ts";
import { readSections } from "../../packages/desktop/src/main/threads/read-section.ts";
import { tempDir } from "../temp.ts";
import { add, connect, context, NONE, type Usage } from "./agent.ts";
import {
  ASK_SECTION,
  DOC_FILE,
  docOf,
  fullHistoryPrompt,
  kindOf,
  load,
  sample,
  type Instance,
} from "./data.ts";
import { checkPrompt, GRADES, majority } from "./judge.ts";
import { RUN, ingest, memoriesFor, paperPrompt, publishedPrompt, visible } from "./mem0.ts";
import {
  MODEL_ID,
  loadEmbedder,
  type Embedder,
} from "../../packages/desktop/src/main/meaning/embedder.ts";
import { ensureMeaningModel } from "../../packages/desktop/scripts/meaning-model.mjs";
import { MeaningIndex } from "../../packages/desktop/src/main/meaning/meaning-index.ts";
import { VectorStore } from "../../packages/desktop/src/main/meaning/store.ts";
import { MEANING_MAX, sectionKey } from "../../packages/core/src/index.ts";

const DESKTOP = path.join(import.meta.dirname, "..", "..", "packages", "desktop");
let embedder: Promise<Embedder> | null = null;

/** The app's meaning index over one question's doc; vectors kept by question, so a re-run embeds nothing. */
async function meaningIndexFor(folder: string, id: string): Promise<MeaningIndex> {
  embedder ??= ensureMeaningModel().then((model) =>
    loadEmbedder({ model, onnx: path.join(DESKTOP, "node_modules", "onnxruntime-node") }),
  );
  const e = await embedder;
  const index = new MeaningIndex(
    () => e,
    () => VectorStore.open(path.join(dir, "meaning-store", ...(M ? ["m"] : []), id), MODEL_ID),
    MODEL_ID,
  );
  await index.folder(folder, [DOC_FILE]);
  await index.settled();
  return index;
}

const sh = (cmd: string, a: string[]) => {
  try {
    return execFileSync(cmd, a, { encoding: "utf8", cwd: import.meta.dirname }).trim();
  } catch {
    return null;
  }
};
// Read before anything runs: a commit made during a long run isn't the code it ran.
const COMMIT = sh("git", ["rev-parse", "HEAD"]);
const DIRTY = (sh("git", ["status", "--porcelain"]) ?? "") !== "";

const { values: args } = parseArgs({
  options: {
    data: { type: "string" },
    "per-type": { type: "string", default: "5" },
    ids: { type: "string" },
    // A file of question IDs already used (one a line, or any text holding them): they're left out.
    exclude: { type: "string" },
    ways: { type: "string", default: "full-context,anur" },
    model: { type: "string", default: "haiku" },
    judge: { type: "string", default: "sonnet" },
    jobs: { type: "string", default: "3" },
  },
});
if (!args.data) throw new Error("Give --data, the path to longmemeval_s_cleaned.json.");
/** LongMemEval_M (~500 chats a question): its file's name says so; its ids are S's, so its caches are apart. */
const M = /longmemeval_m/i.test(path.basename(args.data));
const WAYS = ["full-context", "anur", "anur-meaning", "mem0", "mem0-published"] as const;
type Way = (typeof WAYS)[number];
const ways = args.ways.split(",").filter((w): w is Way => (WAYS as readonly string[]).includes(w));
const all = await load(args.data);
const picked = args.ids
  ? args.ids.split(",").map((id) => {
      const q = all.find((x) => x.question_id === id);
      if (!q) throw new Error(`No question ${id}.`);
      return q;
    })
  : sample(await excluding(all, args.exclude), Number(args["per-type"]));
/** The questions not named in `file`, so a new sample is of questions never used before. */
async function excluding(qs: Instance[], file: string | undefined): Promise<Instance[]> {
  if (!file) return qs;
  const text = await readFile(file, "utf8");
  return qs.filter((q) => !text.includes(q.question_id));
}

const budget = Number(process.env.BENCH_MAX_TOKENS ?? 0);
let spent = 0;

const dir = path.join(import.meta.dirname, "results");
await mkdir(dir, { recursive: true });
const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${String(process.pid)}`;
const out = path.join(dir, `${stamp}.jsonl`);
const record = (line: Record<string, unknown>) =>
  appendFile(out, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);

const ANUR_TOOLS = /anur_|ToolSearch/i;
const agent = await connect(args.model, ANUR_TOOLS);
const judge = await connect(args.judge, /^$/);

// Anur's tool socket: a token per question, answering from that question's doc.
const socket = new AnurSocket(await tempDir("anur-lme-s-"));
await socket.start();

// The paper's instruction, with the history as this doc's sections instead of in the prompt.
const ANUR_RULE =
  "The sections of this doc are your past chats with a user, each under its date. Please answer the question based on the relevant chat history: find it with Anur's anur_search_sections tool and read it with anur_read_section. Don't read files or run commands.";

type Result = {
  id: string;
  kind: string;
  way: Way;
  hypothesis: string;
  usage: Usage;
  ms: number;
  calls: string[];
  label: boolean;
  check: string;
};

async function ask(q: Instance, way: Way): Promise<Omit<Result, "label" | "check">> {
  if (way === "full-context") {
    const chat = await agent.session(null, THINKING_TOOLS);
    try {
      const r = await chat.ask(fullHistoryPrompt(q));
      return {
        id: q.question_id,
        kind: kindOf(q),
        way,
        hypothesis: r.reply,
        usage: chat.used(),
        ms: r.ms,
        calls: chat.calls(),
      };
    } finally {
      await chat.end();
    }
  }
  if (way === "mem0" || way === "mem0-published") {
    const entry = stored[q.question_id];
    if (!entry) throw new Error(`${q.question_id} isn't stored in Mem0.`);
    // Answering from part of a history would score Mem0 on what it never got.
    if (entry.failed > 0)
      throw new Error(`${q.question_id}: ${String(entry.failed)} pairs weren't stored in Mem0.`);
    const user = entry.user;
    // One search a question, shared by both prompts.
    let found = retrieved.get(q.question_id);
    if (!found) {
      found = memoriesFor(user, q.question);
      retrieved.set(q.question_id, found);
    }
    const memories = await found;
    const chat = await agent.session(null, THINKING_TOOLS);
    try {
      const r = await chat.ask(
        way === "mem0" ? paperPrompt(q, memories.text) : publishedPrompt(q, memories.text),
      );
      return {
        id: q.question_id,
        kind: kindOf(q),
        way,
        hypothesis: way === "mem0" ? r.reply : visible(r.reply),
        usage: chat.used(),
        ms: r.ms,
        calls: chat.calls(),
      };
    } finally {
      await chat.end();
    }
  }
  const { doc } = docOf(q);
  const folder = await tempDir("anur-lme-f-");
  await writeFile(path.join(folder, DOC_FILE), doc);
  const tree = buildSectionTree(doc, { fileName: DOC_FILE });
  const index = tree.sections.findIndex((s) => s.path.at(-1) === ASK_SECTION);
  const bundle = buildBundle({
    text: doc,
    tree,
    index,
    docPath: DOC_FILE,
    rules: ["ancestors-own-text", "section-subtree", "doc-outline", "fetch-hint"],
    findings: [],
  }).markdown;
  // anur-meaning: the app's own meaning index over the doc, as the meaning process keeps it.
  const meaning = way === "anur-meaning" ? await meaningIndexFor(folder, q.question_id) : null;
  const answerTool = async (tool: string, a: unknown) => {
    const x = (a ?? {}) as { words?: unknown; section?: unknown; more?: unknown };
    if (tool === "anur_search_sections") {
      if (typeof x.words !== "string" || !x.words.trim())
        return { error: "Say which words to look for." };
      const words = x.words.trim();
      const found = await searchSections({ path: folder, docs: [DOC_FILE], offloaded: [] }, words);
      // As threads.ts searchSectionsReport answers it.
      const close = meaning
        ? ((await meaning.search(
            folder,
            words,
            new Set(found.hits.map((h) => sectionKey(h.doc, h.path))),
            MEANING_MAX,
          )) ?? [])
        : [];
      return { text: sectionHitsText(words, found, close) };
    }
    if (tool === "anur_read_section")
      return typeof x.section === "string"
        ? readSections(
            doc,
            DOC_FILE,
            [
              x.section,
              ...(Array.isArray(x.more)
                ? x.more.filter((m): m is string => typeof m === "string").slice(0, 9)
                : []),
            ],
            false,
          )
        : { error: "Say which section, by its heading." };
    if (tool === "anur_outline")
      return {
        text: tree.sections
          .map((s) => `${"  ".repeat(s.path.length - 1)}- ${s.path.at(-1) ?? ""}`)
          .join("\n"),
      };
    if (tool === "anur_name_thread") return { text: "Recorded." };
    return { error: "Not available here." };
  };
  const token = socket.issue(async (tool, a) => {
    const answer = await answerTool(tool, a);
    // A search's whole answer, and a read's first line: enough to see what each step found.
    const text = "text" in answer ? answer.text : answer.error;
    await record({
      kind: "tool",
      id: q.question_id,
      tool,
      args: a ?? null,
      answer:
        tool === "anur_read_section"
          ? text
              .split("\n")
              .filter((l, i, all) => i === 0 || all[i - 2] === "---")
              .join(" | ")
          : text,
      chars: text.length,
    });
    return answer;
  });
  const chat = await agent.session({ socket: socket.path, token }, THINKING_TOOLS);
  try {
    const r = await chat.ask(
      `${bundle}\n\n---\n\n${ANUR_RULE}\n\nCurrent Date: ${q.question_date}\nQuestion: ${q.question}\nAnswer:`,
    );
    return {
      id: q.question_id,
      kind: kindOf(q),
      way,
      hypothesis: r.reply,
      usage: chat.used(),
      ms: r.ms,
      calls: chat.calls(),
    };
  } finally {
    socket.revoke(token);
    await chat.end();
  }
}

async function check(q: Instance, hypothesis: string): Promise<{ label: boolean; check: string }> {
  const prompt = checkPrompt(
    q.question_type,
    q.question,
    String(q.answer),
    hypothesis,
    q.question_id.endsWith("_abs"),
  );
  const replies = await Promise.all(
    Array.from({ length: GRADES }, async () => {
      const chat = await judge.session(null, []);
      try {
        return (await chat.ask(prompt)).reply;
      } finally {
        await chat.end();
      }
    }),
  );
  return { label: majority(replies), check: replies.join(" | ") };
}

/** Claude Code's answer when the plan's usage limit is reached, as a reply or an error. */
export const LIMIT =
  /hit your (session |usage |weekly )?limit|usage limit reached|limit · resets|rate.?limit/i;
const WAIT_MS = 10 * 60 * 1000;
const WAIT_MAX_MS = 8 * 60 * 60 * 1000;

/** Runs `f`, and while Claude Code says the usage limit is reached, waits and runs it again. */
async function untilNoLimit<T>(f: () => Promise<T>, text: (x: T) => string): Promise<T> {
  const started = Date.now();
  for (;;) {
    let limited: string;
    try {
      const x = await f();
      if (!LIMIT.test(text(x)) || text(x).length > 300) return x;
      limited = text(x);
    } catch (e) {
      if (!LIMIT.test(String(e))) throw e;
      limited = String(e);
    }
    if (Date.now() - started > WAIT_MAX_MS) throw new Error(`Usage limit for 8 hours: ${limited}`);
    await record({ kind: "limit", said: limited.slice(0, 300) });
    process.stdout.write(`Usage limit reached; trying again in 10 minutes.\n`);
    await new Promise((r) => setTimeout(r, WAIT_MS));
  }
}

// Mem0's ways: every history stored first, as Mem0's runner does, then searched once a question.
const stored = ways.some((w) => w.startsWith("mem0"))
  ? await ingest(
      picked,
      path.join(dir, RUN === "anur1" ? "mem0-stored.json" : `mem0-stored-${RUN}.json`),
      Number(process.env.MEM0_JOBS ?? 10),
      (l) => process.stdout.write(`${l}\n`),
    )
  : {};
const retrieved = new Map<string, Promise<{ text: string; n: number }>>();

const results: Result[] = [];
const failed: { id: string; way: Way; error: string }[] = [];
const work = picked.flatMap((q) => ways.map((way) => ({ q, way })));
let next = 0;
async function worker() {
  for (let item = work[next++]; item; item = work[next++]) {
    const { q, way } = item;
    if (budget && spent > budget) {
      failed.push({ id: q.question_id, way, error: `Stopped: past ${String(budget)} tokens.` });
      continue;
    }
    try {
      const a = await untilNoLimit(
        () => ask(q, way),
        (x) => x.hypothesis,
      );
      spent += context(a.usage) + a.usage.output;
      const c = await untilNoLimit(
        () => check(q, a.hypothesis),
        (x) => x.check,
      );
      const r = { ...a, ...c };
      results.push(r);
      await record({
        ...r,
        kind: "answer",
        type: r.kind,
        question: q.question,
        answer: q.answer,
        date: q.question_date,
      });
      process.stdout.write(
        `${way} ${q.question_id} ${kindOf(q)}: ${c.label ? "right" : "wrong"} · ${String(Math.round(context(a.usage) / 1000))}k · ${(a.ms / 1000).toFixed(1)}s\n`,
      );
    } catch (e) {
      failed.push({ id: q.question_id, way, error: String(e) });
      await record({ kind: "failed", id: q.question_id, way, error: String(e) });
    }
  }
}
await Promise.all(Array.from({ length: Math.max(1, Number(args.jobs)) }, worker));

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (i: number) => s[i] ?? 0;
  return s.length
    ? (at(Math.floor((s.length - 1) / 2)) + at(Math.ceil((s.length - 1) / 2))) / 2
    : 0;
};
const summary = ways.map((way) => {
  const rs = results.filter((r) => r.way === way);
  const kinds = [...new Set(rs.map((r) => r.kind))].sort();
  return {
    way,
    answered: rs.length,
    accuracy: rs.length ? rs.filter((r) => r.label).length / rs.length : 0,
    byKind: Object.fromEntries(
      kinds.map((k) => {
        const ks = rs.filter((r) => r.kind === k);
        return [k, { n: ks.length, right: ks.filter((r) => r.label).length }];
      }),
    ),
    tokensMedian: median(rs.map((r) => context(r.usage))),
    tokensAll: rs.reduce((u, r) => add(u, r.usage), NONE),
    secondsMedian: median(rs.map((r) => r.ms / 1000)),
    toolCallsMedian: median(rs.map((r) => r.calls.length)),
  };
});
await writeFile(
  path.join(dir, `${stamp}.json`),
  JSON.stringify(
    {
      provenance: {
        benchmark: `LongMemEval_${M ? "M" : "S"} (cleaned), https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned`,
        commit: COMMIT,
        dirty: DIRTY,
        claudeCode: sh("claude", ["--version"]),
        model: agent.modelName(),
        judge: judge.modelName(),
        judgePrompts: "src/evaluation/evaluate_qa.py, word for word; the paper's judge is GPT-4o",
        judgeGrades: `${String(GRADES)} an answer, the majority counts`,
        answerPrompt: "full-context: src/generation full-history, json, direct reading",
        ids: picked.map((q) => q.question_id),
        perType: args.ids ? null : Number(args["per-type"]),
        host: `${os.platform()} ${os.release()}`,
      },
      summary,
      failed,
    },
    null,
    2,
  ),
);
for (const s of summary)
  process.stdout.write(
    `${s.way}: ${(s.accuracy * 100).toFixed(1)}% of ${String(s.answered)} · ${String(Math.round(s.tokensMedian / 1000))}k a question · ${s.secondsMedian.toFixed(1)}s · ${String(s.toolCallsMedian)} tool calls\n`,
  );
if (failed.length) process.stdout.write(`${String(failed.length)} failed; see ${stamp}.json\n`);
process.stdout.write(`Wrote evals/longmemeval/results/${stamp}: .jsonl, .json\n`);
socket.close();
agent.close();
judge.close();
