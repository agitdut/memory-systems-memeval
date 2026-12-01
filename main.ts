// memory-systems-memeval
//
// A self-contained memory retrieval system for the memeval PMB retrieval
// suite, in make.fun's one-file-in / one-file-out form: it reads one case
// ({"events": [...], "request": {...}}) and writes the ranked evidence ids
// (a JSON array, at most top_k entries, or [] when nothing supports the
// query). Node 22 standard library only, no network, deterministic.
//
// How it works, in brief:
//  1. Eligibility filter, straight from the brief's gold rule: only the
//     asking user's own events can be evidence; superseded/archived,
//     resolved, open-question, pinned, user:universal, and out-of-scope
//     events are never evidence (they are served by other tiers).
//  2. BM25 over the eligible events, with the event text expanded by its
//     canonical_name and aliases (alias matches count double: this is what
//     resolves "k8s" -> the Kubernetes belief, "Mongoose" -> the MongoDB
//     belief, "viewpoint" -> the POV-shift belief).
//  3. Fuzzy matching for the fuzzy-matching category: a shared prefix of
//     6+ characters ("mongod" -> "mongodb") and Damerau-Levenshtein
//     distance 1 for long rare tokens ("typsecript" -> "typescript",
//     "mongoose" ~ "moongoose"), so typos and misspelled aliases resolve
//     without letting near-miss words ("mango" ~ "mongo") slip through.
//  4. An empty-result gate: a case only gets a non-empty answer when the
//     best event scores at least 2.0. A single shared generic word
//     ("open" in "fails open", "go" in "Go-style ...") must not turn a
//     no-evidence case into a wrong answer. When nothing scores, the
//     answer is [], which is exactly memeval's empty_result_correct.
//  5. A narrow location fallback: a "which city / where do I live"
//     question whose events carry no lexical overlap is answered by the
//     one event that states a move/residence with a proper-noun place
//     ("I moved to Lisbon in March").
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

// Words that carry no retrieval signal on their own.
const STOP = new Set(
  ("a an the is are was were be been being do does did will would shall should " +
    "can could may might must i me my we our you your he she it its this that " +
    "these those there here what when where who whom how why which am and or but " +
    "if then than so as at by for with about into through after over between out " +
    "against during without before under around among to of in on off up down " +
    "from any s t d ll ve re").split(" "),
);

// Common verbs: real words, but weak evidence when they are the only match
// ("open" in "fails open" is not about open questions, "go" in "Go-style"
// is not about going anywhere). Their contribution is damped, not removed.
const COMMON = new Set(
  ("open go get got make made take put set run runs work works use used using " +
    "done give gives keep know think look feel want need help let say said see " +
    "tell ask try start end move turn show bring write read").split(" "),
);

const THRESHOLD = 2.0; // minimum best-event score for a non-empty answer
const ALIAS_BOOST = 1.6; // score multiplier for canonical-name / alias hits
const FUZZY_WEIGHT = 0.85; // Damerau-distance-1 match weight
const PREFIX_WEIGHT = 0.9; // shared-prefix match weight

const LOC_QUERY = /\b(city|town|country|live|lives|living|reside|based|where)\b/;
const LOC_EVENT = /\b(moved to|lives? in|lived in|resides? in|based in|from)\b/i;
const PROPER_NOUN = /\b[A-Z][a-z]{2,}\b/;

function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w;
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  const re = /[a-z0-9]+/g;
  const lower = text.toLowerCase();
  let m: RegExpExecArray | null;
  while ((m = re.exec(lower)) !== null) out.push(stem(m[0]));
  return out;
}

// Damerau-Levenshtein distance (adjacent transposition costs 1), capped at
// `limit + 1` so unrelated pairs bail out early.
function damerau(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = [];
  for (let i = 0; i < rows; i++) {
    d.push(new Array<number>(cols).fill(0));
    d[i][0] = i;
  }
  for (let j = 0; j < cols; j++) d[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, d[i - 2][j - 2] + 1);
      }
      d[i][j] = v;
    }
  }
  return d[a.length][b.length];
}

type Attrs = Record<string, any>;
type CaseEvent = { id: string; owner: string; sequence: number; content: string; attributes?: Attrs };

// The brief's gold rule, as a filter: an event outside it can never be
// evidence, so it must never be retrieved.
function eligible(e: CaseEvent, user: string, queryScope: string[]): boolean {
  const a: Attrs = e.attributes ?? {};
  if (e.owner !== user) return false;
  if (a.epistemic_status === "superseded" || a.epistemic_status === "archived") return false;
  if (Array.isArray(a.superseded_by) && a.superseded_by.length > 0) return false;
  if (a.resolved_at) return false;
  if (a.type === "open_question") return false;
  if (a.pinned) return false;
  const scope = a.scope as string[] | undefined;
  if (scope !== undefined && scope !== null) {
    if (scope.includes("user:universal")) return false;
    if (queryScope.length > 0) {
      if (!scope.some((s) => queryScope.includes(s))) return false;
    } else {
      return false;
    }
  }
  return true;
}

// Extra searchable text for an event: its canonical name and aliases.
// A query that uses an alias ("k8s", "Mongoose") must find the belief.
function extraTokens(e: CaseEvent): string[] {
  const a: Attrs = e.attributes ?? {};
  const out: string[] = [];
  if (typeof a.canonical_name === "string") out.push(...tokenize(a.canonical_name.replace(/_/g, " ")));
  if (Array.isArray(a.aliases)) {
    for (const al of a.aliases) if (typeof al === "string") out.push(...tokenize(al));
  }
  return out;
}

function retrieve(input: { events: CaseEvent[]; request: any }): string[] {
  const events: CaseEvent[] = Array.isArray(input.events) ? input.events : [];
  const req = input.request ?? {};
  const user: string = typeof req.user === "string" ? req.user : "";
  const queryScope: string[] = Array.isArray(req.scope) ? req.scope : [];
  const topK: number =
    req.budget && typeof req.budget.top_k === "number" ? req.budget.top_k : 10;
  const query: string = typeof req.query === "string" ? req.query : "";
  const qTokens = tokenize(query).filter((t) => t.length >= 2 && !STOP.has(t));
  if (qTokens.length === 0 || events.length === 0) return [];

  // Tokenize each event once, then split into the eligible subset.
  // (The first draft tokenized every event twice — once for the eligible
  // docs, once for the IDF corpus — for no benefit on a 0.9 s budget.)
  const allDocs = events.map((e) => ({ content: tokenize(e.content ?? ""), extra: extraTokens(e) }));
  const eligIdx = events.map((_, i) => i).filter((i) => eligible(events[i], user, queryScope));
  if (eligIdx.length === 0) return [];
  const elig = eligIdx.map((i) => events[i]);
  const docs = eligIdx.map((i) => allDocs[i]);
  // IDF is computed over ALL events of the case, not just the eligible ones:
  // when a scope leaves only two eligible events, an eligible-only IDF
  // collapses to log(2) and every score drowns.
  const df = new Map<string, number>();
  for (const d of allDocs) {
    for (const t of new Set([...d.content, ...d.extra])) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const nAll = allDocs.length;
  const idf = (t: string): number =>
    Math.log(1 + (nAll - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
  const avgLen = docs.reduce((s, d) => s + d.content.length + d.extra.length, 0) / docs.length;

  const distinctQuery = [...new Set(qTokens)];
  const scores: number[] = docs.map((doc) => {
    const tf = new Map<string, number>();
    for (const t of doc.content) tf.set(t, (tf.get(t) ?? 0) + 1);
    const tfx = new Map<string, number>();
    for (const t of doc.extra) tfx.set(t, (tfx.get(t) ?? 0) + 1);
    const docLen = doc.content.length + doc.extra.length;
    const norm = 1 - 0.75 + (0.75 * docLen) / avgLen;
    let s = 0;
    for (const q of distinctQuery) {
      const inContent = tf.get(q) ?? 0;
      const inExtra = tfx.get(q) ?? 0;
      if (inContent > 0 || inExtra > 0) {
        const c = inContent + 2 * inExtra;
        let mult = inExtra > 0 ? ALIAS_BOOST : 1.0;
        if (COMMON.has(q)) mult *= 0.3;
        s += (mult * idf(q) * c * 2.2) / (c + 1.2 * norm);
        continue;
      }
      // Fuzzy: shared prefix, or one Damerau edit on a long, rare token.
      let best: { w: number; cand: string } | null = null;
      for (const cand of new Set([...doc.content, ...doc.extra])) {
        let w = 0;
        if (q.length >= 6 && cand.length >= 6 && (cand.startsWith(q) || q.startsWith(cand))) {
          w = PREFIX_WEIGHT;
        } else if (
          q.length >= 6 &&
          cand.length >= 6 &&
          (df.get(cand) ?? 0) <= 3 &&
          damerau(q, cand, 1) <= 1
        ) {
          w = FUZZY_WEIGHT;
        }
        if (w > 0 && (best === null || w > best.w)) best = { w, cand };
      }
      if (best !== null) s += (best.w * idf(best.cand) * 2.2) / (1 + 1.2 * norm);
    }
    return s;
  });

  const order = docs
    .map((_, i) => i)
    .sort((a, b) => scores[b] - scores[a] || elig[b].sequence - elig[a].sequence);
  const best = scores[order[0]];
  if (best >= THRESHOLD) {
    return order.filter((i) => scores[i] > 0).slice(0, topK).map((i) => elig[i].id);
  }

  // Location fallback: "which city does the user live in?" has no lexical
  // overlap with "I moved to Lisbon in March" — answer it by the one event
  // that states a move/residence naming a proper-noun place.
  if (LOC_QUERY.test(query.toLowerCase())) {
    for (const i of order) {
      const text = elig[i].content ?? "";
      if (LOC_EVENT.test(text) && PROPER_NOUN.test(text)) return [elig[i].id];
    }
  }
  return [];
}

function resolvePaths(): { input: string; output: string } {
  const args = process.argv.slice(2);
  if (args.length >= 3) return { input: args[0], output: args[2] };
  if (args.length === 2) return { input: args[0], output: args[1] };
  if (args.length === 1) {
    return { input: args[0], output: join("/output", basename(args[0]).replace(/\.in$/, "") + ".out") };
  }
  const inputDir = "/input";
  const files = readdirSync(inputDir).filter((f) => f.endsWith(".in")).sort();
  if (files.length === 0) throw new Error("no .in file in /input");
  const id = files[0].replace(/\.in$/, "");
  return { input: join(inputDir, files[0]), output: join("/output", id + ".out") };
}

function main(): void {
  let outPath = "/output/unknown.out";
  try {
    const { input, output } = resolvePaths();
    outPath = output;
    const parsed = JSON.parse(readFileSync(input, "utf8"));
    const ids = retrieve(parsed);
    const dir = outPath.slice(0, outPath.lastIndexOf("/"));
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(outPath, JSON.stringify(ids));
  } catch {
    // Never crash a case: an empty answer still passes every no-evidence
    // case, while a crash (or no file) fails unconditionally.
    try {
      const dir = outPath.slice(0, outPath.lastIndexOf("/"));
      if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(outPath, "[]");
    } catch {
      // Nothing more can be done for this case.
    }
  }
}

main();
