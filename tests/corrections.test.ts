import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, writeFile } from "node:fs/promises";
import { issue, verify } from "../src/dispatch.js";
import { correctionReview, issueCorrections, verifyCorrections } from "../src/corrections.js";
import { fixture, frame } from "./fixture.js";

// Round one: a full, closed session. Round two arrives as a second batch and
// re-opens the same session under its own sequence, corrects one answer, and
// withdraws the segment that round one had published.
function rounds() {
  const first = [
    "open", "step", "clip", "answer", "close",
  ];
  void first;
  return {
    one: frame("open", 1, { seat: "Host", room: "Stage", team: "Math", minute: 10, received: 10 }) +
      frame("step", 2, { seat: "Presenter", tool: "Graph", result: "done", note: "首轮演示", minute: 15, received: 15 }) +
      frame("clip", 3, { seat: "Presenter", clip: "Main", start: 12, end: 18, access: "public", minute: 19, received: 19 }) +
      frame("answer", 4, { seat: "Host", topic: "Limits", text: "首轮答辩", minute: 20, received: 20 }) +
      frame("close", 5, { seat: "Host", outcome: "complete", minute: 21, received: 24 }),
    two: frame("open", 1, { seat: "Host", room: "Stage", team: "Math", minute: 30, received: 30, round: 2 }) +
      frame("step", 2, { seat: "Presenter", tool: "Graph", result: "done", note: "补答辩演示", minute: 35, received: 35, round: 2 }) +
      frame("clip", 3, { seat: "Presenter", clip: "Main", start: 32, end: 38, access: "public", minute: 39, received: 39, round: 2 }) +
      frame("answer", 4, { seat: "Host", topic: "Limits", text: "更正后的答辩", minute: 40, received: 40, round: 2 }) +
      frame("close", 5, { seat: "Host", outcome: "complete", minute: 41, received: 44, round: 2 }),
  };
}

const checks = [
  { id: "Check", clip: "Main", session: "Demo", seat: "Guest", seen: 25, start: 11, end: 19, verdict: "confirmed" },
  { id: "Check2", clip: "Main", session: "Demo", round: 2, seat: "Guest", seen: 45, start: 31, end: 39,
    verdict: "confirmed" },
];

async function twoRounds(options: { closeSecond?: boolean } = {}) {
  const text = rounds();
  const w = await fixture(text.one, "", checks);
  const input = { ...w.input };
  const first = w.get("round1.json");
  const issued1 = await issue(input, 25, first);
  await w.json("sources.json", { sources: [{ id: "Back", path: "back.txt" }, { id: "Front", path: "front.txt" },
    { id: "Second", path: "second.txt" }] });
  await writeFile(w.get("second.txt"), text.two);
  const second = w.get("round2.json");
  const issued2 = await issue(input, options.closeSecond === false ? 39 : 50, second);
  return { w, input, first, second, issued1, issued2 };
}

function planFor(issued1: { checksum: string }, issued2: { checksum: string }, plan: Record<string, unknown>) {
  return { schema: "show-corrections/1", show: "SchoolShow",
    rounds: [{ id: "First", report: issued1.checksum, cutoff: 25 },
      { id: "Second", report: issued2.checksum, cutoff: (plan.secondCutoff as number) ?? 50 }],
    ...plan };
}

test("each round keeps its own closure while the second round corrects an answer", async t => {
  const { w, first, second, issued1, issued2 } = await twoRounds();
  t.after(w.close);
  await w.json("plan.json", planFor(issued1, issued2, {
    consents: [], withdrawals: [],
    corrections: [{ id: "C1", round: "Second", target: "Second", session: "Demo", question: "Limits",
      evidence: { session: "Demo", round: 2, sequence: 4 }, received: 44, requires: [] }],
  }));
  const review = await correctionReview(first, second, w.get("plan.json"), 50);
  assert.deepEqual(review.rounds.map(row => [row.id, row.conclusion.map(x => [x.session, x.outcome])]),
    [["First", [["Demo", "complete"]]], ["Second", [["Demo", "complete"]]]]);
  assert.deepEqual(review.rounds.map(row => row.conclusion[0].closure?.sequence), [5, 5]);
  const answer = review.answers.find(row => row.session === "Demo" && row.question === "Limits")!;
  assert.equal(answer.confirmed?.text, "首轮答辩");
  assert.equal(answer.confirmed?.report, "First");
  assert.deepEqual(answer.effective, { report: "Second", round: 2, sequence: 4, text: "更正后的答辩",
    source: "correction", correction: "C1" });
});

test("an unfinished correction leaves the confirmed answer and the signed file untouched", async t => {
  const { w, first, second, issued1, issued2 } = await twoRounds();
  t.after(w.close);
  await w.json("plan.json", planFor(issued1, issued2, {
    consents: [{ id: "Venue", round: "Second", kind: "venue", expires: 60, withdrawn: 43 }], withdrawals: [],
    corrections: [{ id: "C1", round: "Second", target: "Second", session: "Demo", question: "Limits",
      evidence: { session: "Demo", round: 2, sequence: 4 }, received: 44, requires: ["Venue"] },
    { id: "C2", round: "Second", target: "Second", session: "Demo", question: "Limits",
      evidence: { session: "Demo", round: 2, sequence: 4 }, received: 60, requires: [] }],
  }));
  const review = await correctionReview(first, second, w.get("plan.json"), 50);
  const answer = review.answers.find(row => row.session === "Demo" && row.question === "Limits")!;
  assert.equal(answer.confirmed?.text, "首轮答辩");
  assert.equal(answer.effective?.source, "confirmed");
  assert.deepEqual(answer.pending, ["C1", "C2"]);
  assert.deepEqual(review.corrections.map(row => [row.id, row.status, row.reason]),
    [["C1", "pending", "consent_withdrawn"], ["C2", "pending", "not_received"]]);
  const out = w.get("evidence.json");
  await issueCorrections(first, second, w.get("plan.json"), 50, out);
  const frozen = await import("node:fs/promises").then(fs => fs.readFile(out));
  await writeFile(w.get("plan.json"), JSON.stringify(planFor(issued1, issued2, {
    consents: [], withdrawals: [],
    corrections: [{ id: "C1", round: "Second", target: "Second", session: "Demo", question: "Limits",
      evidence: { session: "Demo", round: 2, sequence: 4 }, received: 44, requires: [] }],
  })));
  const later = await correctionReview(first, second, w.get("plan.json"), 50);
  assert.equal(later.answers[0].effective?.source, "correction");
  assert.deepEqual(await (await import("node:fs/promises")).readFile(out), frozen);
  await assert.rejects(verifyCorrections(first, second, w.get("plan.json"), out), /has changed/);
  assert.equal((await verifyCorrections(first, second, w.get("plan.json"), out).catch(() => null)), null);
});

test("withdrawals and consents apply only to the round that recorded them", async t => {
  const { w, first, second, issued1, issued2 } = await twoRounds();
  t.after(w.close);
  await w.json("plan.json", planFor(issued1, issued2, {
    consents: [{ id: "VenueA", round: "First", kind: "venue", expires: 60 },
      { id: "VenueB", round: "Second", kind: "venue", expires: 60, withdrawn: 43 }],
    withdrawals: [
      { id: "W1", round: "Second", session: "Demo", clip: "Main", recorded: 42, explanation: "第二轮撤回" },
      { id: "W2", round: "First", session: "Demo", clip: "Main", recorded: 51, explanation: "复核之后才到" },
    ],
    corrections: [
      { id: "C1", round: "First", target: "Second", session: "Demo", question: "Limits",
        evidence: { session: "Demo", round: 2, sequence: 4 }, received: 44, requires: [] },
      { id: "C2", round: "Second", target: "Second", session: "Demo", question: "Limits",
        evidence: { session: "Demo", round: 2, sequence: 4 }, received: 44, requires: ["VenueA"] },
    ],
  }));
  const review = await correctionReview(first, second, w.get("plan.json"), 50);
  const [one, two] = review.rounds;
  assert.equal(one.segments[0].available, true);
  assert.equal(one.segments[0].conditions.publication, "public");
  assert.equal(two.segments[0].available, false);
  assert.equal(two.segments[0].conditions.publication, "withdrawn");
  assert.deepEqual(two.segments[0].observations.map(row => row.id), ["Check2"]);
  assert.deepEqual(review.corrections.map(row => [row.id, row.status, row.reason]), [
    ["C1", "rejected", "future_round_target"],
    ["C2", "rejected", "scope_from_other_round"],
  ]);
  // W2 arrives after this review instant: not yet known, while the signed
  // first-round report keeps its own public scope.
  assert.deepEqual(review.withdrawals.map(row => [row.id, row.status]),
    [["W1", "applied"], ["W2", "not_recorded"]]);
});

test("publishing scope never crosses rounds and old signed files re-verify with their own batch", async t => {
  const { w, input, first, second, issued1, issued2 } = await twoRounds();
  t.after(w.close);
  await w.json("plan.json", planFor(issued1, issued2, { consents: [], withdrawals: [], corrections: [] }));
  const review = await correctionReview(first, second, w.get("plan.json"), 50);
  assert.deepEqual(review.rounds[0].segments.map(row => row.window), [{ start: 12, end: 18 }]);
  assert.deepEqual(review.rounds[1].segments.map(row => row.window), [{ start: 32, end: 38 }]);
  assert.deepEqual(review.rounds.map(row => row.segments.map(x => x.available)), [[true], [true]]);
  // The first report predates the second batch; verification still uses only
  // the sources sealed with it, even though the manifest has since grown.
  assert.equal((await verify(input, first)).verified, true);
  assert.equal((await verify(input, second)).verified, true);
  // Changing a source the first report never covered cannot disturb it.
  await appendFile(w.get("second.txt"), "\n");
  assert.equal((await verify(input, first)).verified, true);
  await assert.rejects(verify(input, second), /inputs changed|byte count/);
});

test("a retracted round-two segment does not rewrite what the first distributor received", async t => {
  const { w, input, first, second, issued1, issued2 } = await twoRounds();
  t.after(w.close);
  const { publicList, evidence, verify: recheck } = await import("../src/dispatch.js");
  const { reconcile } = await import("../src/acceptance-receipts.js");

  // The first distributor took delivery of round one, before any second round.
  const receipts = { schema: "show-receipts/1", show: "SchoolShow", report: issued1.checksum,
    distributor: "Publisher", copies: [{ session: "Demo", clip: "Main", begin: 12, end: 18,
      received: 26, disposition: "ready" }] };
  await w.json("receipts.json", receipts);
  const audit = await reconcile(first, w.get("receipts.json"), 27);
  assert.deepEqual(audit.ready.map(row => row.id), ["Demo/Main"]);

  // Round two now withdraws its own segment; that must not touch round one's.
  await w.json("plan.json", planFor(issued1, issued2, {
    consents: [], corrections: [],
    withdrawals: [{ id: "W1", round: "Second", session: "Demo", clip: "Main", recorded: 42,
      explanation: "第二轮撤回该段" }],
  }));
  const review = await correctionReview(first, second, w.get("plan.json"), 50);
  assert.deepEqual(review.rounds.map(row => row.segments.map(x => x.conditions.publication)),
    [["public"], ["withdrawn"]]);

  // The signed first-round report still lists and replays its own material with
  // the batch it sealed, and its distributor ledger still reconciles unchanged.
  const list = await publicList(first);
  assert.deepEqual(list.available, [{ session: "Demo", clip: "Main", window: { start: 12, end: 18 } }]);
  assert.equal((await evidence(first, input.manifest, "Demo")).frames.length, 5);
  assert.equal((await recheck(input, first)).verified, true);
  assert.deepEqual((await reconcile(first, w.get("receipts.json"), 27)).ready.map(row => row.id),
    ["Demo/Main"]);
  // A receipt presented against round one for round two's timing is not accepted.
  await w.json("receipts.json", { ...receipts,
    copies: [{ session: "Demo", clip: "Main", round: 2, begin: 32, end: 38, received: 46,
      disposition: "ready" }] });
  const crossed = await reconcile(first, w.get("receipts.json"), 50);
  assert.deepEqual(crossed.unauthorized.map(row => row.id), ["Demo/2/Main"]);
});

test("re-verification still notices when a source the old batch sealed is gone", async t => {
  const { w, input, first } = await twoRounds();
  t.after(w.close);
  await writeFile(w.get("sources.json"), JSON.stringify({ sources: [{ id: "Back", path: "back.txt" }] }));
  await assert.rejects(verify(input, first), /inputs changed/);
});
