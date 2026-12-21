"""Recompute every number in the post and blog from the files in data/. Run: python3 scripts/score.py"""
import json, statistics
from math import comb
from pathlib import Path

D = Path(__file__).resolve().parent.parent / "data"

def lines(p):
    return [json.loads(l) for l in open(p) if l.strip()]

def answers(paths, way):
    return {r["id"]: r for p in paths for r in lines(p) if r.get("kind") == "answer" and r["way"] == way}

def mcnemar(a, b):
    """Exact two-sided McNemar test on the questions only one side got right."""
    n, k = a + b, min(a, b)
    return min(1.0, 2 * sum(comb(n, i) for i in range(k + 1)) / 2**n)

KINDS = [("single-session-user", "Facts you said"), ("single-session-assistant", "Facts the assistant said"),
         ("single-session-preference", "Preferences"), ("multi-session", "Counting across chats"),
         ("knowledge-update", "Facts that changed"), ("temporal-reasoning", "Dates and order")]
kind = lambda r: "abstention" if r["id"].endswith("_abs") else r["type"]

full = answers([D / "all-500/full-context-answers.jsonl"], "full-context")
full_ok = json.load(open(D / "all-500/full-context-labels-3-grades.json"))
anur = answers([D / "all-500/anur-answers-part-a.jsonl", D / "all-500/anur-answers-part-b.jsonl"], "anur-meaning")
anur_ok = {i: r["label"] for i, r in anur.items()}
assert len(full) == len(anur) == len(full_ok) == 500

print("All 500, each answer graded three times, majority counts")
print(f"{'':28}{'Whole history':>14}{'Anur':>8}")
for k, name in KINDS + [("abstention", "No answer")]:
    ids = [i for i, r in full.items() if kind(r) == k]
    pct = lambda ok: f"{100 * sum(ok[i] for i in ids) / len(ids):.0f}%"
    print(f"{name + f' ({len(ids)})':28}{pct(full_ok):>14}{pct(anur_ok):>8}")
f, a = sum(full_ok.values()), sum(anur_ok.values())
only_f = sum(full_ok[i] and not anur_ok[i] for i in full)
only_a = sum(anur_ok[i] and not full_ok[i] for i in full)
print(f"{'All 500':28}{100 * f / 500:>13.1f}%{100 * a / 500:>7.1f}%")
print(f"Only whole history right: {only_f}, only Anur right: {only_a}, McNemar p = {mcnemar(only_f, only_a):.2f}")

def tok(rs):
    return {k: sum(r["usage"][k] for r in rs) for k in ("input", "cachedWrite", "cachedRead", "output")}

print("\nTokens, all 500 (Haiku 5.5)")
for name, rs in [("Whole history", full.values()), ("Anur", anur.values())]:
    t = tok(rs)
    new = statistics.median(r["usage"]["input"] + r["usage"]["cachedWrite"] for r in rs)
    secs = statistics.median(r["ms"] for r in rs) / 1000
    print(f"{name}: {t['cachedWrite'] / 1e6:.2f}M cache writes, {t['cachedRead'] / 1e6:.2f}M cache reads, "
          f"{t['output'] / 1e6:.2f}M output; median {new / 1000:.0f}k new tokens and {secs:.1f} s a question")

# Haiku 5.5 list prices per million tokens (input, cache write, cache read, output), from
# https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-07: up to 100k-token prompts, and over.
UP_TO, OVER = (0.10, 0.125, 0.01, 0.50), (0.50, 0.625, 0.05, 2.50)
def price(t, p):
    return (t["input"] * p[0] + t["cachedWrite"] * p[1] + t["cachedRead"] * p[2] + t["output"] * p[3]) / 1e6
flat = lambda t: t["input"] + 1.25 * t["cachedWrite"] + 0.1 * t["cachedRead"] + 5 * t["output"]
tf, ta = tok(full.values()), tok(anur.values())
# A whole-history prompt holds the whole history, so it is never under 100k tokens.
smallest_full = min(r["usage"]["input"] + r["usage"]["cachedWrite"] + r["usage"]["cachedRead"] for r in full.values())
# An Anur prompt grows with each tool call. The data has each question's totals, not each call's, so a
# question is charged the over-100k price if its new tokens plus one re-read of its setup could pass 100k.
bound = lambda r: (r["usage"]["input"] + r["usage"]["cachedWrite"]
                   + r["usage"]["cachedRead"] / max(1, len(r["calls"]) + 1))
over = [r for r in anur.values() if bound(r) > 100_000]
print(f"Smallest whole-history prompt: {smallest_full / 1000:.0f}k tokens; "
      f"Anur questions that might pass 100k, charged the higher price: {len(over)} of 500")
pf = price(tf, OVER)
pa = sum(price(tok([r]), OVER if bound(r) > 100_000 else UP_TO) for r in anur.values())
print(f"Token cost, flat (cache write 1.25x, read 0.1x, output 5x an input token): Anur {100 * flat(ta) / flat(tf):.0f}% of whole history")
print(f"List price for the 500: whole history ${pf:.2f}, Anur ${pa:.2f} ({100 * pa / pf:.1f}%); "
      f"${pf / 500:.3f} against ${pa / 500:.4f} an answer")

print("\nMem0, on the 99 questions where Mem0 stored every chat holding the answer")
ids99 = json.load(open(D / "mem0-99/ids-99.json"))
mem0_ok = json.load(open(D / "mem0-99/mem0-first-59-labels-3-grades.json"))
for p in ("mem0-10-more", "mem0-30-new"):
    mem0_ok.update({i: r["label"] for i, r in answers([D / f"mem0-99/{p}-answers.jsonl"], "mem0").items()})
assert all(i in mem0_ok for i in ids99) and len(ids99) == 99
for name, ok in [("Whole history", full_ok), ("Anur", anur_ok), ("Mem0", mem0_ok)]:
    n = sum(ok[i] for i in ids99)
    print(f"{name}: {n} of 99 ({n / 99:.1%})")
oa = sum(anur_ok[i] and not mem0_ok[i] for i in ids99)
om = sum(mem0_ok[i] and not anur_ok[i] for i in ids99)
print(f"Only Anur right: {oa}, only Mem0 right: {om}, McNemar p = {mcnemar(oa, om):.2f}")

print("\nLongMemEval_M (about 474 chats a question), a sample of 70: ten of each kind")
m70 = answers([D / "m-70/anur-answers.jsonl"], "anur-meaning")
assert len(m70) == 70
print(f"Anur on M, graded once: {sum(r['label'] for r in m70.values())} of 70")
# Two later passes, each three grades an answer with the majority counting, on M and on S. The S answers
# are the earlier Anur run in full-context-answers.jsonl (way "anur-meaning"), from the same days' code.
for name in ("m", "s"):
    passes = [json.load(open(D / f"m-70/{name}-labels-3-grades-pass-{n}.json")) for n in (1, 2)]
    assert all(set(p) == set(m70) for p in passes)
    print(f"Anur on {name.upper()}, the same 70, three grades: " + " and ".join(f"{sum(p.values())}" for p in passes) + " of 70")
