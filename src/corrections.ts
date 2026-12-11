import { key, object, time, type Activity } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

type Archive = Awaited<ReturnType<typeof archived>>;
type Report = Archive["report"];
type Answer = Extract<Activity, { type: "answer" }>;

interface Round {
  id: string;
  report: string;
  cutoff: number;
}
interface Consent {
  id: string;
  round: string;
  kind: "venue" | "audience";
  expires: number;
  withdrawn?: number;
}
interface Withdrawal {
  id: string;
  round: string;
  session: string;
  clip: string;
  recorded: number;
  explanation: string;
}
interface Correction {
  id: string;
  round: string;
  target: string;
  session: string;
  question: string;
  evidence: { session: string; round: number; sequence: number };
  received: number;
  requires: string[];
}
interface Plan {
  show: string;
  rounds: Round[];
  consents: Consent[];
  withdrawals: Withdrawal[];
  corrections: Correction[];
}

function hash(value: unknown, name: string) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("invalid " + name);
  return value;
}
function description(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid " + name);
  }
  return value.normalize("NFC");
}
function list<T>(raw: unknown, maximum: number, name: string, read: (value: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > maximum) throw new Error("invalid " + name);
  return raw.map(read);
}

function round(item: unknown): Round {
  const row = object(item, ["id", "report", "cutoff"], "correction round");
  return { id: key(row.id, "round"), report: hash(row.report, "round report"),
    cutoff: time(row.cutoff, "round cutoff") };
}
function consent(item: unknown): Consent {
  const row = object(item, ["id", "round", "kind", "expires", "withdrawn"], "consent");
  if (row.kind !== "venue" && row.kind !== "audience") throw new Error("invalid consent kind");
  return { id: key(row.id, "consent"), round: key(row.round, "consent round"), kind: row.kind,
    expires: time(row.expires, "consent deadline"),
    withdrawn: row.withdrawn === undefined ? undefined : time(row.withdrawn, "consent withdrawal") };
}
function withdrawal(item: unknown): Withdrawal {
  const row = object(item, ["id", "round", "session", "clip", "recorded", "explanation"], "withdrawal");
  return { id: key(row.id, "withdrawal"), round: key(row.round, "withdrawal round"),
    session: key(row.session, "withdrawal session"), clip: key(row.clip, "withdrawal clip"),
    recorded: time(row.recorded, "withdrawal receipt"),
    explanation: description(row.explanation, "withdrawal explanation") };
}
function correction(item: unknown): Correction {
  const row = object(item, ["id", "round", "target", "session", "question", "evidence", "received", "requires"],
    "correction");
  const evidence = object(row.evidence, ["session", "round", "sequence"], "correction evidence");
  const requires = row.requires === undefined ? [] : list(row.requires, 100, "required consents",
    value => key(value, "required consent"));
  if (new Set(requires).size !== requires.length) throw new Error("duplicate required consent");
  return { id: key(row.id, "correction"), round: key(row.round, "correction round"),
    target: key(row.target, "correction target"), session: key(row.session, "correction session"),
    question: key(row.question, "question"), evidence: { session: key(evidence.session, "evidence session"),
      round: evidence.round === undefined ? 1 : time(evidence.round, "evidence round", 1),
      sequence: time(evidence.sequence, "evidence sequence", 1) },
    received: time(row.received, "correction receipt"), requires };
}

function planDocument(raw: unknown): Plan {
  const row = object(raw, ["schema", "show", "rounds", "consents", "withdrawals", "corrections"], "correction plan");
  if (row.schema !== "show-corrections/1") throw new Error("unknown correction plan");
  const rounds = list(row.rounds, 2, "rounds", round)
    .sort((a, b) => a.cutoff - b.cutoff || compare(a.id, b.id));
  if (rounds.length !== 2) throw new Error("a correction plan needs exactly two rounds");
  if (rounds[0].cutoff > rounds[1].cutoff || rounds[0].id === rounds[1].id) {
    throw new Error("invalid round order");
  }
  const roundIds = new Set(rounds.map(item => item.id));
  const consents = list(row.consents, 200, "consents", consent).sort((a, b) => compare(a.id, b.id));
  if (new Set(consents.map(item => item.id)).size !== consents.length) throw new Error("duplicate consent");
  for (const item of consents) {
    if (!roundIds.has(item.round)) throw new Error("consent cites unknown round");
  }
  const withdrawals = list(row.withdrawals, 20_000, "withdrawals", withdrawal)
    .sort((a, b) => compare(a.id, b.id));
  if (new Set(withdrawals.map(item => item.id)).size !== withdrawals.length) throw new Error("duplicate withdrawal");
  for (const item of withdrawals) {
    if (!roundIds.has(item.round)) throw new Error("withdrawal cites unknown round");
  }
  const corrections = list(row.corrections, 20_000, "corrections", correction)
    .sort((a, b) => a.received - b.received || compare(a.id, b.id));
  if (new Set(corrections.map(item => item.id)).size !== corrections.length) throw new Error("duplicate correction");
  const known = new Set(consents.map(item => item.id));
  for (const item of corrections) {
    if (!roundIds.has(item.round) || !roundIds.has(item.target)) throw new Error("correction cites unknown round");
    for (const id of item.requires) if (!known.has(id)) throw new Error("correction cites unknown consent");
  }
  return { show: key(row.show, "show"), rounds, consents, withdrawals, corrections };
}

function sessionOf(report: Report, id: string) {
  return report.sessions.find(row => row.id === id);
}
function roundOf(report: Report, id: string, round: number) {
  return sessionOf(report, id)?.rounds?.find(row => row.round === round);
}
function roundOutcomeOf(report: Report, id: string, round: number) {
  const session = sessionOf(report, id);
  if (!session) return undefined;
  if (session.rounds) return session.rounds.find(row => row.round === round)?.outcome;
  return round === 1 ? session.outcome : undefined;
}
// Single-round reports keep the historical shape with no per-round table, so
// their closure is read straight from the close event of the one round.
function closureOf(report: Report, id: string, round: number) {
  const session = sessionOf(report, id);
  if (!session) return null;
  if (session.rounds) return session.rounds.find(row => row.round === round)?.closure ?? null;
  if (round !== 1) return null;
  const closed = [...session.events].reverse().find(row => row.type === "close");
  return closed && closed.type === "close"
    ? { sequence: closed.sequence, minute: closed.minute, span: closed.span } : null;
}
function answersOf(report: Report, id: string, round: number) {
  return sessionOf(report, id)?.events.filter((row): row is Answer =>
    row.type === "answer" && (row.round ?? 1) === round) ?? [];
}
function latestAnswer(report: Report, id: string, round: number, question: string) {
  return answersOf(report, id, round).filter(row => row.topic === question)
    .sort((a, b) => a.sequence - b.sequence).at(-1);
}
function eventAt(report: Report, id: string, round: number, sequence: number) {
  return sessionOf(report, id)?.events.find(row => (row.round ?? 1) === round && row.sequence === sequence);
}

type ConsentState = "valid" | "expired" | "withdrawn";
function consentState(item: Consent, cutoff: number): ConsentState {
  if (item.withdrawn !== undefined && item.withdrawn <= cutoff) return "withdrawn";
  if (item.expires < cutoff) return "expired";
  return "valid";
}

type CorrectionStatus = "applied" | "pending" | "rejected";
interface CorrectionResult {
  id: string;
  round: string;
  target: string;
  session: string;
  question: string;
  evidence: Correction["evidence"];
  received: number;
  status: CorrectionStatus;
  reason: string | null;
  conclusion: { round: string; roundNo: number; session: string; outcome: string } | null;
  requires: { id: string; state: ConsentState }[];
}

export async function correctionReview(first: string, second: string, planPath: string, cutoff: number) {
  const [a, b, raw] = await Promise.all([archived(first), archived(second), readJSON(planPath)]);
  const plan = planDocument(raw);
  const archives = new Map<string, Archive>([[plan.rounds[0].id, a], [plan.rounds[1].id, b]]);
  for (const item of plan.rounds) {
    const archive = archives.get(item.id)!;
    if (archive.checksum !== item.report || archive.report.cutoff !== item.cutoff) {
      throw new Error("correction plan refers to another round report");
    }
    if (archive.report.show !== plan.show) throw new Error("correction plan mixes different shows");
  }
  time(cutoff, "correction cutoff", plan.rounds[1].cutoff);

  const order = new Map(plan.rounds.map((item, index) => [item.id, index + 1]));
  const consents = new Map(plan.consents.map(item => [item.id, item]));
  const cutoffOf = (id: string) => archives.get(id)!.report.cutoff;
  const stateOf = (item: Consent) => consentState(item, cutoffOf(item.round));

  const withdrawals = plan.withdrawals.map(item => {
    const own = archives.get(item.round)!;
    const ownRound = order.get(item.round)!;
    const other = plan.rounds.find(row => row.id !== item.round)!;
    const elsewhere = archives.get(other.id)!.report.clips.some(row => row.session === item.session
      && row.id === item.clip && (row.round ?? 1) === ownRound);
    const mine = own.report.clips.some(row => row.session === item.session && row.id === item.clip
      && (row.round ?? 1) === ownRound);
    let status: "applied" | "not_recorded" | "recorded" | "unknown_segment";
    let reason: string | null = null;
    // Withdrawals take effect as of the review cutoff: a withdrawal recorded
    // after the review instant is not yet known, but one recorded after the
    // round's own signed report still governs this review — it never edits the
    // signed report itself.
    if (mine) status = item.recorded <= cutoff ? "applied" : "not_recorded";
    else if (elsewhere) {
      status = "recorded";
      reason = "scope_from_other_round";
    } else {
      status = "unknown_segment";
      reason = "unknown_segment";
    }
    return { ...item, status, reason };
  });
  const withdrawn = new Set(withdrawals.filter(row => row.status === "applied")
    .map(row => row.round + "/" + (order.get(row.round) ?? 1) + "/" + row.session + "/" + row.clip));

  function segments(id: string) {
    const report = archives.get(id)!.report;
    const ownRound = order.get(id)!;
    return report.clips.filter(row => (row.round ?? 1) === ownRound).map(row => {
      const isWithdrawn = withdrawn.has(id + "/" + ownRound + "/" + row.session + "/" + row.id);
      const evidence = row.evidence.map(item => ({ seat: item.seat, id: item.id, verdict: item.verdict,
        seen: item.seen, start: item.start, end: item.end }));
      const conflicting = row.status === "conflicting_evidence" || evidence.some(item => item.verdict === "obscured");
      const observers = conflicting ? "conflicting"
        : evidence.some(item => item.verdict === "confirmed") ? "confirmed" : "missing";
      const publication = isWithdrawn ? "withdrawn"
        : row.status === "public" || row.status === "internal" ? row.status : "withheld";
      return {
        session: row.session, clip: row.id, window: row.window,
        status: row.status, available: row.status === "public" && !isWithdrawn,
        observations: evidence,
        conditions: { observers, publication,
          reason: isWithdrawn ? "withdrawn_by_round" : publication === "withheld" ? row.status : null },
      };
    }).sort((x, y) => compare(x.session, y.session) || compare(x.clip, y.clip));
  }

  const results: CorrectionResult[] = plan.corrections.map(item => {
    const evidenceArchive = archives.get(item.round)!;
    const targetArchive = archives.get(item.target)!;
    const ownRound = order.get(item.round)!;
    const base: Omit<CorrectionResult, "status" | "reason"> = {
      id: item.id, round: item.round, target: item.target, session: item.session,
      question: item.question, evidence: item.evidence, received: item.received,
      conclusion: roundOf(evidenceArchive.report, item.evidence.session, item.evidence.round)
        ? { round: item.round, roundNo: item.evidence.round, session: item.evidence.session,
          outcome: roundOf(evidenceArchive.report, item.evidence.session, item.evidence.round)!.outcome }
        : null,
      requires: item.requires.map(id => ({ id, state: stateOf(consents.get(id)!) })) };
    const settle = (status: CorrectionStatus, reason: string | null): CorrectionResult =>
      ({ ...base, status, reason });

    // A correction may only rely on evidence and consents recorded in its own
    // round, and it can only correct a statement already made — never one from
    // a round that has not happened yet. A later round may still revise an
    // earlier round's answer ("先前说法"), but not the other way round.
    const targetRoundNo = order.get(item.target)!;
    if (targetRoundNo > ownRound) return settle("rejected", "future_round_target");
    if (item.evidence.round !== ownRound) return settle("rejected", "wrong_round_evidence");
    for (const id of item.requires) {
      if (consents.get(id)!.round !== item.round) return settle("rejected", "scope_from_other_round");
    }
    if (item.received > cutoff) return settle("pending", "not_received");

    const cited = eventAt(evidenceArchive.report, item.evidence.session, item.evidence.round,
      item.evidence.sequence);
    if (!cited || cited.type !== "answer" || cited.topic !== item.question) {
      return settle("pending", "evidence_missing");
    }
    if (item.received < cited.received) return settle("rejected", "before_evidence");
    if (roundOutcomeOf(evidenceArchive.report, item.evidence.session, item.evidence.round) !== "complete") {
      return settle("pending", "evidence_round_incomplete");
    }
    if (!sessionOf(targetArchive.report, item.session)) return settle("pending", "target_answer_missing");
    if (!latestAnswer(targetArchive.report, item.session, targetRoundNo, item.question)) {
      return settle("pending", "target_answer_missing");
    }
    if (roundOutcomeOf(targetArchive.report, item.session, targetRoundNo) !== "complete") {
      return settle("pending", "target_round_incomplete");
    }
    for (const id of item.requires) {
      const state = stateOf(consents.get(id)!);
      if (state === "withdrawn") return settle("pending", "consent_withdrawn");
      if (state === "expired") return settle("pending", "consent_expired");
    }
    return settle("applied", null);
  });

  const byPair = new Map<string, CorrectionResult[]>();
  for (const row of results) {
    const id = row.session + "/" + row.question;
    const rows = byPair.get(id) ?? [];
    rows.push(row);
    byPair.set(id, rows);
  }
  const pairs = new Map<string, { session: string; question: string }>();
  for (const item of plan.rounds) {
    for (const session of archives.get(item.id)!.report.sessions) {
      for (const answer of session.events) {
        if (answer.type === "answer") pairs.set(session.id + "/" + answer.topic,
          { session: session.id, question: answer.topic });
      }    }
  }
  for (const row of results) {
    pairs.set(row.session + "/" + row.question, { session: row.session, question: row.question });
  }

  // "Confirmed" is the answer each round itself closed on: a later round's
  // extra answer does not silently become the confirmed statement — only an
  // applied correction replaces one. Pending or rejected corrections never do.
  const answers = [...pairs.values()].sort((x, y) => compare(x.session, y.session)
    || compare(x.question, y.question)).map(pair => {
    let confirmed: { report: string; round: number; sequence: number; text: string } | null = null;
    for (const item of plan.rounds) {
      const roundNo = order.get(item.id)!;
      const answer = latestAnswer(archives.get(item.id)!.report, pair.session, roundNo, pair.question);
      if (roundOutcomeOf(archives.get(item.id)!.report, pair.session, roundNo) === "complete" && answer) {
        confirmed = { report: item.id, round: roundNo, sequence: answer.sequence, text: answer.text };
        break;
      }
    }
    const rows = byPair.get(pair.session + "/" + pair.question) ?? [];
    let effective: typeof confirmed & { source: "confirmed" | "correction"; correction: string | null }
      | null = confirmed ? { ...confirmed, source: "confirmed", correction: null } : null;
    // A correction can revise an answer only when the round that carried the
    // new evidence also produced that newer answer — not when it merely cites
    // an earlier round's reply to "correct" itself.
    const appliedRows = rows.filter(item => item.status === "applied").sort((x, y) =>
      order.get(x.round)! - order.get(y.round)!);
    for (const row of appliedRows) {
      const answer = eventAt(archives.get(row.round)!.report, row.evidence.session, row.evidence.round,
        row.evidence.sequence);
      if (!answer || answer.type !== "answer") continue;
      const newer = !confirmed || order.get(row.round)! >= (order.get(confirmed.report) ?? 0);
      if (!newer) continue;
      effective = { report: row.round, round: answer.round ?? 1, sequence: answer.sequence, text: answer.text,
        source: "correction", correction: row.id };
    }
    return {
      session: pair.session, question: pair.question, confirmed, effective,
      applied: rows.filter(row => row.status === "applied").map(row => row.id),
      pending: rows.filter(row => row.status === "pending").map(row => row.id),
      rejected: rows.filter(row => row.status === "rejected").map(row => row.id),
    };
  }).filter(row => row.confirmed || row.applied.length || row.pending.length || row.rejected.length);

  const rounds = plan.rounds.map(item => {
    const archive = archives.get(item.id)!;
    const ownRound = order.get(item.id)!;
    return {
      id: item.id, report: item.report, cutoff: item.cutoff,
      conclusion: archive.report.sessions.map(session => {
        return {
          session: session.id, round: ownRound,
          outcome: roundOutcomeOf(archive.report, session.id, ownRound) ?? "open",
          team: session.team, room: session.room,
          closure: closureOf(archive.report, session.id, ownRound),
          answers: answersOf(archive.report, session.id, ownRound)
            .map(answer => ({ sequence: answer.sequence, topic: answer.topic, text: answer.text })),
        };
      }).sort((x, y) => compare(x.session, y.session)),
      segments: segments(item.id),
    };
  });

  return {
    schema: "show-correction-review/1",
    show: plan.show,
    cutoff,
    rounds,
    consents: plan.consents.map(item => ({ id: item.id, round: item.round, kind: item.kind,
      expires: item.expires, withdrawn: item.withdrawn ?? null, state: stateOf(item) })),
    answers,
    corrections: results.sort((x, y) => x.received - y.received || compare(x.id, y.id)),
    withdrawals,
  };
}

export async function issueCorrections(first: string, second: string, planPath: string, cutoff: number, path: string) {
  const review = await correctionReview(first, second, planPath, cutoff);
  const envelope = { checksum: digest(review), review };
  await writeOnce(path, envelope);
  return envelope;
}

export async function verifyCorrections(first: string, second: string, planPath: string, path: string) {
  const envelope = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "review"], "correction envelope");
  const checksum = hash(envelope.checksum, "correction review");
  const review = object(envelope.review,
    ["schema", "show", "cutoff", "rounds", "consents", "answers", "corrections", "withdrawals"],
    "correction review");
  if (review.schema !== "show-correction-review/1" || digest(review) !== checksum) {
    throw new Error("invalid correction review");
  }
  if (digest(await correctionReview(first, second, planPath, time(review.cutoff, "cutoff"))) !== checksum) {
    throw new Error("correction evidence has changed");
  }
  return { verified: true, checksum };
}
