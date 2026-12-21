# LongMemEval: an agent that searches vs. one given the whole history

Every answer, grade, tool call and token count behind our December 2026 LongMemEval post. `python3 scripts/score.py` recomputes every number below from the files in `data/`, using only Python's standard library.

## Results

[LongMemEval_S](https://arxiv.org/abs/2410.10813) (the [cleaned set](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)): 500 questions, each with its own history of about 48 chat sessions. Every question was answered by Claude Haiku 5.5, two ways:

- **Whole history:** the paper's full-history prompt, every session in it.
- **Anur:** the history as one Anur doc, a section per session. The agent finds what it needs with Anur's search and read tools.

Claude Sonnet 5.5 graded each answer three times with the paper's grading prompts, word for word, and the majority counts. (The paper grades with GPT-4o.)

| | Whole history | Anur |
|---|---|---|
| Facts you said (64) | 95% | 91% |
| Facts the assistant said (56) | 95% | 100% |
| Preferences (30) | 57% | 60% |
| Counting across chats (121) | 78% | 69% |
| Facts that changed (72) | 92% | 86% |
| Dates and order (127) | 87% | 87% |
| No answer (30) | 83% | 80% |
| **All 500** | **85.2%** | **82.6%** |

43 questions only the whole history got right and 30 only Anur got right (exact McNemar test, p = 0.16).

**Tokens and price.** A median question sent 209k new tokens with the whole history and 42k on Anur, and took 8.2 s against 11.1 s.

| All 500 | Cache writes | Cache reads | Output |
|---|---|---|---|
| Whole history | 103.59M | 5.80M | 0.30M |
| Anur | 21.50M | 47.84M | 0.58M |

- **Counted flat** (cache writes 1.25×, cache reads 0.1× and output 5× an input token), Anur costs 26% of the whole history.
- **At Haiku 5.5's list prices** it costs $3.69 against $65.79 for the 500, about 0.7 cents an answer against 13 cents. Haiku 5.5 charges five times more for a prompt over 100k tokens, and every whole-history prompt is over that line: the smallest is 200k.
- **Charged conservatively.** The files give each question's totals, not each call's. So the 5 Anur questions whose prompt might pass 100k are charged the higher rate too.
- **Not a bill.** The runs went through Claude Code, so these are list prices for the measured tokens. Prices are from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing), read on 2026-12-07.

**Mem0, on 99 questions.** Mem0's free tier ran out while storing the histories. We scored the 99 questions where Mem0 stored every chat holding the answer, with the paper's answer prompt and the same grader:

| | Right |
|---|---|
| Whole history | 86 (86.9%) |
| Anur | 83 (83.8%) |
| Mem0 | 81 (81.8%) |

Anur got 9 questions right that Mem0 missed, and Mem0 got 7 that Anur missed (p = 0.80).

**LongMemEval_M, on 70 questions.** M gives each question about 474 chats, about 1.2M tokens: past Claude's context window, so the whole history can't run. We ran Anur on a sample of 70, ten of each kind, picked by the harness's fixed sample (lowest SHA-1 of the question id within each kind), and the same 70 on S with the same code:

| The same 70 | Graded once | Three grades, two passes |
|---|---|---|
| Anur on S | | 56 and 57 (80–81%) |
| Anur on M | 49 (70%) | 49 and 50 (70–71%) |

This run came a day before the 500 above, on Anur before the read fix (see Notes), and the S answers on these 70 are the earlier Anur run in `full-context-answers.jsonl`. Whole history and Mem0 weren't run on M.

## Files

| File | What's in it |
|---|---|
| `data/all-500/anur-answers-part-{a,b}.jsonl` | Anur, all 500: part a holds the first 56, then the disk filled up. Its 9 `failed` lines say so; those questions were answered in part b with the other 444. |
| `data/all-500/anur-run-b.json` | Part b's provenance: commit, Claude Code version, models, judge, question ids, summary. |
| `data/all-500/full-context-answers.{json,jsonl}` | Whole history, all 500 (`way: "full-context"`). The file also has an earlier Anur run (`way: "anur-meaning"`) from before the read fix; only the LongMemEval_M comparison uses it. |
| `data/all-500/full-context-labels-3-grades.json` | Whole-history answers regraded three times, the majority label per question. |
| `data/mem0-99/mem0-first-59-*` | Mem0's first 59 questions: answers with the paper's prompt (`way: "mem0"`), and with Mem0's own published prompt (`mem0-published`, not used in the results). The `label` in these lines is a single grade; `mem0-first-59-labels-3-grades.json` has the three-grade labels used above. |
| `data/mem0-99/mem0-{10-more,30-new}-*` | Mem0's other 40 questions, graded three times. |
| `data/mem0-99/ids-99.json` | The 99 question ids. |
| `prompts/` | What the models saw, generated from the harness at the run's commit: Anur's prompt for one question, the start of a whole-history prompt, Anur's tool descriptions, a grading prompt and the Mem0 prompts. |
| `data/m-70/anur-answers.jsonl`, `anur-run.json` | Anur on LongMemEval_M, the 70, graded once, with the run's provenance. |
| `data/m-70/{m,s}-labels-3-grades-pass-{1,2}.json` | The 70 regraded on M and on S, two passes of three grades each, the majority label per question. |
| `harness/` | The harness that ran it all, as of commit `acdb944b`. |
| `scripts/score.py` | Recomputes every number in this README. |

Each `answer` line in a `.jsonl` holds:
- `id`, `type` and `question`
- the gold `answer`
- the agent's reply (`hypothesis`) and the tool calls it made (`calls`)
- token `usage` and time in `ms`
- the judge's three replies (`check`) and the `label`

Each `tool` line holds one Anur tool call: its arguments, and what the tool answered. A read records only the first line of each section it returned.

## Notes

- **One answer per question.** Each question was answered once per way. Only the grading was repeated, three times.
- **Development questions.** Before this run, 105 of the 500 questions had shown us four faults in Anur's search, which we fixed in the app. On the other 395 the gap is the same: 84.3% against 81.8%.
- **The read fix.** Before this run, reading several sections at once could pass Claude Code's ~50 KB tool-answer limit, and the agent then saw only the first 2 KB. That hit 30 of the 500. Anur's reads now stop under the limit and say what's left. The fix shipped in the app, and Anur's 500 were rerun after it. The whole-history answers didn't change, so they were regraded rather than rerun.
- **Claude Code setup.** The agents ran in Claude Code (2.1.337) with our own user setup. One Anur answer used a team member's first name, which is replaced with "[name removed]" in `anur-answers-part-b.jsonl`.
- **The harness's code.** `harness/` is a copy of `evals/longmemeval/` in [HeyAnurAI/Anur](https://github.com/HeyAnurAI/Anur) (Apache-2.0) at `acdb944b`. The M run used `main` at `7ce8b234` with `subset.ts` added.

## Reproduce

The harness calls into the Anur app's code, so it runs from the Anur repo. It answers and grades with your own Claude Code (signed in, with access to Haiku 5.5 and Sonnet 5.5), so every run spends your tokens; `BENCH_MAX_TOKENS` stops it past that many.

```bash
git clone https://github.com/HeyAnurAI/Anur && cd Anur
git checkout acdb944b9c51842ce58d65e4734e3adc64b02401
pnpm install   # Node 26 or later
# longmemeval_s_cleaned.json from https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
node evals/longmemeval/run.ts --data longmemeval_s_cleaned.json --per-type 500 \
  --ways full-context,anur-meaning --model haiku --judge sonnet --jobs 4
```

Each answer is graded three times as it runs. To regrade a run's answers: `node evals/longmemeval/rejudge.ts <run.jsonl> <way> - 3 <labels.json>`. For M, cut the questions you want out of `longmemeval_m_cleaned.json` first (`node evals/longmemeval/subset.ts <in.json> <ids> <out.json>`; the file is too big to parse whole) and keep `longmemeval_m` in the output's file name. Expect your numbers to move by a point or two: each question is answered once, and the grader is a model.

## Cite

The write-up: [I tested whether Anur saves tokens. Here's what happened.](https://heyanur.ai/blog/longmemeval) (heyanur.ai, 2026-12-07). `CITATION.cff` gives GitHub's "Cite this repository" for this repo.

```bibtex
@misc{anur2026longmemeval,
  author       = {Khandelwal, Harshit},
  title        = {{LongMemEval} results: an agent that searches an {Anur} doc against one given the whole history},
  year         = {2026},
  howpublished = {\url{https://github.com/HeyAnurAI/longmemeval-results}},
  note         = {Write-up: \url{https://heyanur.ai/blog/longmemeval}}
}
```
