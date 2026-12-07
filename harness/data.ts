/**
 * LongMemEval (Wu et al., ICLR 2025): its instances, a fixed sample of them,
 * and each instance's chat history as one Anur doc, a section per session.
 * Data: https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { buildSectionTree } from "../../packages/core/src/index.ts";

export type Turn = { role: "user" | "assistant"; content: string; has_answer?: boolean };
export type Instance = {
  question_id: string;
  question_type: string;
  question: string;
  answer: string | number;
  question_date: string;
  haystack_session_ids: string[];
  haystack_dates: string[];
  haystack_sessions: Turn[][];
  answer_session_ids: string[];
};

export async function load(file: string): Promise<Instance[]> {
  return JSON.parse(await readFile(file, "utf8")) as Instance[];
}

/** The type the paper reports a question under: abstention apart from the rest. */
export const kindOf = (q: Pick<Instance, "question_id" | "question_type">) =>
  q.question_id.endsWith("_abs") ? "abstention" : q.question_type;

/** `n` of each kind, the same every time: lowest hash of the question's ID first. */
export function sample(all: readonly Instance[], n: number): Instance[] {
  const hash = (id: string) => createHash("sha1").update(id).digest("hex");
  const byKind = new Map<string, Instance[]>();
  for (const q of all) byKind.set(kindOf(q), [...(byKind.get(kindOf(q)) ?? []), q]);
  return [...byKind.keys()]
    .sort()
    .flatMap((k) =>
      [...(byKind.get(k) ?? [])]
        .sort((a, b) => hash(a.question_id).localeCompare(hash(b.question_id)))
        .slice(0, n),
    );
}

/** Sessions oldest first, as the haystack dates order them. */
function sessionsInOrder(q: Instance) {
  return q.haystack_sessions
    .map((turns, i) => ({ turns, date: q.haystack_dates[i] ?? "", id: q.haystack_session_ids[i] }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export const DOC_FILE = "Past chats.md";
export const ASK_SECTION = "Questions";

/**
 * The history as Anur keeps past chats (past-chats.ts transcript): one doc,
 * each session a section headed by its date, the person's turns as "You".
 * A Questions section comes first, for the thread that asks.
 */
export function docOf(q: Instance): { doc: string; headings: string[] } {
  const seen = new Map<string, number>();
  const headings: string[] = [];
  const parts = sessionsInOrder(q).map((s) => {
    const n = (seen.get(s.date) ?? 0) + 1;
    seen.set(s.date, n);
    const heading = n === 1 ? `Chat on ${s.date}` : `Chat on ${s.date}, part ${String(n)}`;
    headings.push(heading);
    const body = sessionBody(s.turns);
    return `## ${heading}\n\n${body}`;
  });
  const doc = `# Past chats\n\nEvery chat you've had with the assistant, oldest first, each under its date.\n\n## ${ASK_SECTION}\n\nQuestions about these chats.\n\n${parts.join("\n\n")}\n`;
  return { doc, headings };
}

/**
 * A turn's text kept inside its session: no line reads as a heading, and a
 * code fence left open is closed, or it would swallow every session after.
 */
export function flatten(text: string): string {
  let open = "";
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (!open) open = fence;
      else if (fence[0] === open[0] && fence.length >= open.length && line.trim() === fence)
        open = "";
      out.push(line);
    } else if (open) out.push(line);
    else
      out.push(
        line
          .replace(/^(\s{0,3})(#{1,6})(\s|$)/, "$1\\$2$3")
          .replace(/^(\s{0,3})(=+|-{2,})(\s*)$/, "$1\\$2$3"),
      );
  }
  if (open) out.push(open);
  return out.join("\n");
}

const said = (turns: readonly Turn[], f: (t: string) => string) =>
  turns.map((t) => `**${t.role === "user" ? "You" : "Assistant"}:** ${f(t.content)}`).join("\n\n");

/** Whether `body` under a heading leaves the next heading standing, and makes none of its own. */
function staysInside(body: string): boolean {
  const names = buildSectionTree(`# T\n\n## A\n\n${body}\n\n## B\n`, {
    fileName: "t.md",
  }).sections.map((x) => x.path.at(-1));
  return names.length === 3 && names[2] === "B";
}

/** A session's turns as text; past what flatten handles, every line that could start a block is escaped. */
export function sessionBody(turns: readonly Turn[]): string {
  const body = said(turns, flatten);
  return staysInside(body) ? body : said(turns, plain);
}

/** Text with no line able to open a block: leading space dropped, a leading mark escaped. */
export function plain(text: string): string {
  return text
    .split("\n")
    .map((l) => l.trimStart().replace(/^([#>|<=`~*+-]|\d+[.)])/, "\\$1"))
    .join("\n");
}

/** The paper's full-history prompt (src/generation, json history, direct reading). */
export function fullHistoryPrompt(q: Instance): string {
  const history = sessionsInOrder(q)
    .map(
      (s, i) =>
        `\n### Session ${String(i + 1)}:\nSession Date: ${s.date}\nSession Content:\n\n${JSON.stringify(s.turns.map(({ role, content }) => ({ role, content })))}\n`,
    )
    .join("");
  return `I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n${history}\n\nCurrent Date: ${q.question_date}\nQuestion: ${q.question}\nAnswer:`;
}
