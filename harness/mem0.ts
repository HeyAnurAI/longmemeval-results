/**
 * Mem0's hosted memory on LongMemEval, as Mem0's own runner does it
 * (github.com/mem0ai/memory-benchmarks, benchmarks/longmemeval/run.py at
 * 4b61c5d, Apache-2.0): each session's turns stored a user/assistant pair at
 * a time, dated by the session (as UTC); then one search with the question,
 * its top 200 memories, oldest first, grouped by date.
 *
 * Two prompts answer from the same memories:
 * - mem0-published: Mem0's answer prompt, verbatim (mem0-answer-prompt.txt,
 *   from that repo's prompts.py). It holds rules written for this
 *   benchmark's own questions ("scratch grains" count as "new layer feed").
 * - mem0: the paper's own prompt, with the memories in place of the chats.
 */
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mem0, type Memory, type Message } from "../context-bench/mem0.ts";
import type { Instance } from "./data.ts";

const TOP_K = 200;
/** Fixed, so a rerun finds what an earlier run stored; MEM0_RUN starts afresh under new users. */
export const RUN = process.env.MEM0_RUN ?? "anur1";

let client: ReturnType<typeof mem0> | null = null;
async function memory() {
  client ??= mem0(
    (await readFile(path.join(os.homedir(), ".config", "anur", "mem0-key"), "utf8")).trim(),
  );
  return client;
}

/** "2023/05/01 (Mon) 21:05" as Unix seconds, read as UTC, as Mem0's runner does. */
export function unixOf(date: string): number | null {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})\s*(?:\([A-Za-z]+\))?\s*(\d{2}):(\d{2})/.exec(date.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  return Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0) / 1000;
}

/** A session's turns in pairs, as Mem0's runner sends them. */
export function pairs(turns: readonly { role: string; content: string }[]): Message[][] {
  const clean = turns.map((t) => ({ role: t.role as Message["role"], content: t.content }));
  const out: Message[][] = [];
  for (let i = 0; i < clean.length; i += 2) out.push(clean.slice(i, i + 2));
  return out;
}

type Done = Record<string, { user: string; done: string[]; failed: number }>;

/**
 * Every question's history stored in Mem0, `jobs` questions at a time. What's
 * stored is kept in `file`, a pair at a time, so a rerun stores nothing twice.
 */
export async function ingest(
  qs: readonly Instance[],
  file: string,
  jobs: number,
  log: (line: string) => void,
): Promise<Done> {
  const done = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as Done;
  const m = await memory();
  let saving = Promise.resolve();
  const save = () => (saving = saving.then(() => writeFile(file, JSON.stringify(done))));
  let next = 0;
  // Mem0's monthly limit refuses every add after it: stop at once, store nothing more.
  const stop: { why: string | null } = { why: null };
  const one = async (q: Instance) => {
    const entry = (done[q.question_id] ??= {
      user: `longmemeval_${q.question_id}_${RUN}`,
      done: [],
      failed: 0,
    });
    // Pairs refused before are tried again.
    entry.failed = 0;
    const seen = new Set(entry.done);
    const sessions = q.haystack_sessions
      .map((turns, i) => ({ turns, date: q.haystack_dates[i] ?? "" }))
      .sort((a, b) => (unixOf(a.date) ?? 0) - (unixOf(b.date) ?? 0));
    for (const [s, session] of sessions.entries())
      for (const [p, messages] of pairs(session.turns).entries()) {
        const key = `s${String(s)}_p${String(p)}`;
        if (stop.why) return;
        if (seen.has(key)) continue;
        if (messages.some((x) => !x.content.trim())) {
          entry.done.push(key);
          continue;
        }
        try {
          await m.addMessages(entry.user, messages, unixOf(session.date) ?? undefined);
          entry.done.push(key);
        } catch (e) {
          if (/\b429\b|limit reached/i.test(String(e))) {
            stop.why ??= String(e);
            return;
          }
          entry.failed++;
          log(`mem0 couldn't store ${q.question_id} ${key}: ${String(e).slice(0, 300)}`);
        }
        // After every pair: a stopped run never stores one twice.
        await save();
      }
    await save();
    log(
      `mem0 stored ${q.question_id}: ${String(entry.done.length)} pairs, ${String(entry.failed)} failed`,
    );
  };
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let q = qs[next++]; q; q = qs[next++]) await one(q);
    }),
  );
  await saving;
  if (stop.why) throw new Error(`Mem0 refused to store more: ${stop.why.slice(0, 300)}`);
  return done;
}

/** The question's top memories, oldest first, grouped under their dates. */
export async function memoriesFor(
  user: string,
  question: string,
): Promise<{ text: string; n: number }> {
  const found: Memory[] = await (await memory()).search(user, question, TOP_K);
  if (found.length === 0) return { text: "(No relevant memories found)", n: 0 };
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "2-digit",
      timeZone: "UTC",
    });
  const lines: string[] = [];
  let current = "";
  for (const r of [...found].sort((a, b) =>
    (a.created_at ?? "").localeCompare(b.created_at ?? ""),
  )) {
    if (r.created_at && day(r.created_at) !== current) {
      current = day(r.created_at);
      lines.push(`\n--- ${current} ---`);
    }
    lines.push(`- ${r.memory}`);
  }
  return { text: lines.join("\n").trim(), n: found.length };
}

/** "2023/05/01 (Mon) 21:05" as "Monday, May 01, 2023", as Mem0's runner shows it. */
function humanDate(date: string): string {
  const t = unixOf(date);
  return t === null
    ? date
    : new Date(t * 1000).toLocaleDateString("en-US", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "2-digit",
        timeZone: "UTC",
      });
}

const PUBLISHED = await readFile(path.join(import.meta.dirname, "mem0-answer-prompt.txt"), "utf8");

export function publishedPrompt(q: Instance, memories: string): string {
  return PUBLISHED.replaceAll("{memories}", memories)
    .replaceAll("{question_date}", humanDate(q.question_date))
    .replaceAll("{question}", q.question);
}

/** The paper's prompt (data.ts fullHistoryPrompt), the memories in place of the chats. */
export function paperPrompt(q: Instance, memories: string): string {
  return `I will give you memories from past chats between you and a user, grouped by date. Please answer the question based on the relevant memories.\n\n\nMemories:\n\n${memories}\n\nCurrent Date: ${q.question_date}\nQuestion: ${q.question}\nAnswer:`;
}

/** The answer a user sees from Mem0's prompt: its thinking tags removed, after "ANSWER:" if any. */
export function visible(reply: string): string {
  const shown = reply.replace(/[<[]mem_thinking[>\]][\s\S]*?[<[]\/mem_thinking[>\]]/g, "").trim();
  return shown.includes("ANSWER:") ? (shown.split("ANSWER:").at(-1) ?? "").trim() : shown;
}
