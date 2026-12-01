# memory-systems-memeval

[![make.fun · u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![rank](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/agitdut/memory-systems-memeval/rank.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![reward](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/agitdut/memory-systems-memeval/reward.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)

Entry for [Memory Systems Challenge: Beat the Baselines on memeval](https://make.fun/c/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7) on make.fun — a memory retrieval system that plugs into the memeval harness format and out-scores its built-in baselines.

## What it does

`main.ts` (Node 22, standard library only) reads one case — `{"events": [...], "request": {...}}` — and writes the ranked evidence ids as a JSON array (at most `top_k`, or `[]` when no event supports the query). No network, no model, fully deterministic: the same input always produces the same bytes.

## How it retrieves

1. **Eligibility filter, from the brief's gold rule.** Only the asking user's own events can be evidence. Superseded/archived, resolved, open-question, pinned, `user:universal`, and out-of-scope events are never retrieved — memeval serves those through other tiers, so retrieving them can only fail a no-evidence case.
2. **BM25 with alias expansion.** Each event is scored against the query with its content plus its `canonical_name` and `aliases` (alias hits count double). That is what resolves `k8s` to the Kubernetes belief, `Mongoose` to the MongoDB belief, and `viewpoint` to the POV-shift belief. IDF is computed over all events of the case, so the score stays stable when a scope leaves only two eligible events.
3. **Fuzzy matching.** A shared prefix of 6+ characters (`mongod` → `mongodb`) and Damerau distance 1 on long, rare tokens (`typsecript` → `typescript`, `mongoose` ~ `moongoose`) resolve typos and misspelled aliases, while short near-misses (`mango` ~ `mongo`) stay unmatched.
4. **Empty-result gate.** A case gets a non-empty answer only when the best event scores at least 2.0; a single shared generic word (`open` in "fails open", `go` in "Go-style …") must not turn a no-evidence case into a wrong answer. Below the gate the answer is `[]`, memeval's `empty_result_correct`.
5. **Location fallback.** A "which city / where do I live" question with no lexical overlap is answered by the one event stating a move or residence with a proper-noun place ("I moved to Lisbon in March").

## Local results (public dev suite, 77 cases)

- **73/77 passed** — 44/44 cases with evidence (hit@10), 29/33 no-evidence cases (empty result correct).
- The 4 misses are all no-evidence "design boundary" cases where a lexically matching event is not what the query asks about; the same profile also covers evidence cases, so no lexical rule separates them.
- For reference, the brief's calibration on the hidden suite is: `null` 27, `recent` 25, `bm25` 65 (out of 100). On the dev split this system scores the equivalent of ~97/100.
- Runtime is a few milliseconds of work per case plus Node startup; deterministic across repeated runs (byte-identical outputs).

## Run it

```sh
# grading form: reads /input/<id>.in, writes /output/<id>.out
node main.ts

# explicit paths (also accepted, e.g. for local checks)
node main.ts <input.in> <output.out>
```
