import { object, time } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

type Report = Awaited<ReturnType<typeof archived>>["report"];
type Session = Report["sessions"][number];
type Finding = Report["clips"][number];
type Answer = Extract<Session["events"][number], { type: "answer" }>;

export interface AnswerView {
  session: string;
  sequence: number;
  topic: string;
  before: { text: string; span: Answer["span"] } | null;
  after: { text: string; span: Answer["span"] } | null;
  result: "unchanged" | "replaced" | "added" | "withdrawn";
  /** A correction that has no confirmed first-round answer to replace. */
  unsubstantiated: boolean;
}

export interface ClipView {
  session: string;
  clip: string;
  window: { start: number; end: number };
  statusBefore: Finding["status"] | null;
  statusAfter: Finding["status"];
  publishedBefore: boolean;
  publishedAfter: boolean;
  withdrawn: boolean;
  /** The independent observations required before this segment can be released. */
  observations: { id: string; seat: string; verdict: "confirmed" | "obscured" }[];
  /** The exact publication condition for this round, derived from this round's evidence. */
  condition: Finding["status"];
}

interface AnswerKey {
  session: string;
  sequence: number;
  topic: string;
}

function keyOf(row: Answer): AnswerKey {
  return { session: row.session, sequence: row.sequence, topic: row.topic };
}
function answerId(row: AnswerKey) {
  return row.session + "/" + row.sequence + "/" + row.topic;
}

function answers(session: Session): Answer[] {
  return session.events.filter((row): row is Answer => row.type === "answer");
}

function answerViews(before: Report, after: Report): AnswerView[] {
  const earlier = new Map<string, { key: AnswerKey; row: Answer }>();
  for (const session of before.sessions) {
    for (const row of answers(session)) {
      const key = keyOf(row);
      earlier.set(answerId(key), { key, row });
    }
  }
  const later = new Map<string, { key: AnswerKey; row: Answer }>();
  for (const session of after.sessions) {
    for (const row of answers(session)) {
      const key = keyOf(row);
      later.set(answerId(key), { key, row });
    }
  }
  const ids = [...new Set([...earlier.keys(), ...later.keys()])].sort(compare);
  const views: AnswerView[] = [];
  for (const id of ids) {
    const old = earlier.get(id) ?? null;
    const next = later.get(id) ?? null;
    const key = (old ?? next)!.key;
    const base = { session: key.session, sequence: key.sequence, topic: key.topic };
    if (old && !next) {
      // A moderated answer that disappears in round two is a withdrawal, not an edit.
      views.push({ ...base, before: { text: old.row.text, span: old.row.span }, after: null,
        result: "withdrawn", unsubstantiated: false });
    } else if (!old && next) {
      // Round two supplies an answer that was never confirmed in round one.
      views.push({ ...base, before: null, after: { text: next.row.text, span: next.row.span },
        result: "added", unsubstantiated: true });
    } else if (old && next) {
      const result: AnswerView["result"] = old.row.text === next.row.text ? "unchanged" : "replaced";
      views.push({ ...base,
        before: { text: old.row.text, span: old.row.span },
        after: { text: next.row.text, span: next.row.span },
        result, unsubstantiated: false });
    }
  }
  return views;
}

function clipViews(before: Report, after: Report): ClipView[] {
  const earlier = new Map<string, Finding>();
  for (const row of before.clips) earlier.set(row.session + "/" + row.id, row);
  const later = new Map<string, Finding>();
  for (const row of after.clips) later.set(row.session + "/" + row.id, row);
  const ids = [...new Set([...earlier.keys(), ...later.keys()])].sort(compare);
  const views: ClipView[] = [];
  for (const id of ids) {
    const old = earlier.get(id) ?? null;
    const next = later.get(id) ?? null;
    // A clip that left the round-two evidence cannot be re-published from that round.
    if (!next) continue;
    const publishedBefore = old?.status === "public";
    const publishedAfter = next.status === "public";
    views.push({
      session: next.session, clip: next.id, window: next.window,
      statusBefore: old ? old.status : null,
      statusAfter: next.status,
      publishedBefore, publishedAfter,
      withdrawn: publishedBefore && !publishedAfter,
      observations: next.evidence.map(row => ({ id: row.id, seat: row.seat, verdict: row.verdict })),
      condition: next.status,
    });
  }
  return views;
}

/**
 * Editorial review across two sealed rounds. Each round is evaluated from its own
 * archived evidence; first-round documents are never rewritten, even when round two
 * withdraws an answer or stops releasing a previously public segment.
 */
export async function editorialReview(firstPath: string, secondPath: string) {
  const [first, second] = await Promise.all([archived(firstPath), archived(secondPath)]);
  const before = first.report;
  const after = second.report;
  if (before.show !== after.show) throw new Error("editorial rounds belong to different shows");
  if (before.cutoff > after.cutoff) throw new Error("editorial rounds are out of receipt order");
  const answerReview = answerViews(before, after);
  const clipReview = clipViews(before, after);
  return {
    schema: "show-editorial/1",
    show: before.show,
    rounds: {
      before: { report: first.checksum, cutoff: before.cutoff },
      after: { report: second.checksum, cutoff: after.cutoff },
    },
    conclusions: {
      correctedAnswers: answerReview.filter(row => row.result === "replaced").length,
      addedAnswers: answerReview.filter(row => row.result === "added").length,
      withdrawnAnswers: answerReview.filter(row => row.result === "withdrawn").length,
      withdrawnClips: clipReview.filter(row => row.withdrawn).length,
      releasedAfter: clipReview.filter(row => row.publishedAfter).length,
    },
    answers: answerReview,
    clips: clipReview,
  };
}

export type Editorial = Awaited<ReturnType<typeof editorialReview>>;

export async function issueEditorial(firstPath: string, secondPath: string, output: string) {
  const review = await editorialReview(firstPath, secondPath);
  const envelope = { checksum: digest(review), editorial: review };
  await writeOnce(output, envelope);
  return envelope;
}

export async function verifyEditorial(firstPath: string, secondPath: string, output: string) {
  const envelope = object(await readJSON(output, 32 * 1024 * 1024), ["checksum", "editorial"], "editorial envelope");
  const editorial = object(envelope.editorial,
    ["schema", "show", "rounds", "conclusions", "answers", "clips"], "editorial review");
  if (editorial.schema !== "show-editorial/1" || digest(editorial) !== envelope.checksum) {
    throw new Error("invalid editorial review");
  }
  const rounds = object(editorial.rounds, ["before", "after"], "editorial rounds");
  for (const side of ["before", "after"] as const) {
    const round = object(rounds[side], ["report", "cutoff"], "editorial round");
    time(round.cutoff, side + " round cutoff");
  }
  if (digest(await editorialReview(firstPath, secondPath)) !== envelope.checksum) {
    throw new Error("editorial review has changed");
  }
  return { verified: true, checksum: envelope.checksum };
}
