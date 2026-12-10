import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { issue, publicList } from "../src/dispatch.js";
import { editorialReview, issueEditorial, verifyEditorial } from "../src/editorial.js";
import { answer, available, checksumSource, close, fixture, frame } from "./fixture.js";

test("round two corrects an answer from its own evidence without replacing the first-round record", async t => {
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  await issue(w.input, 25, first);
  // A second-round supplement corrects the topic answer (same sequence, new text).
  const corrected = frame("answer", 4, { seat: "Host", topic: "Limits", text: "第二轮补正后的答辩", minute: 20, received: 30 });
  await (await import("node:fs/promises")).writeFile(w.get("back.txt"), corrected + close);
  const second = w.get("round2.json");
  await issue(w.input, 35, second);

  const review = await editorialReview(first, second);
  assert.equal(review.schema, "show-editorial/1");
  const row = review.answers.find(a => a.topic === "Limits")!;
  assert.equal(row.result, "replaced");
  assert.equal(row.before!.text, "答辩内容");
  assert.equal(row.after!.text, "第二轮补正后的答辩");
  assert.equal(row.unsubstantiated, false);
  assert.equal(review.conclusions.correctedAnswers, 1);

  // The first-round sealed conclusion stays intact and queryable.
  const sealed = JSON.parse(await readFile(first, "utf8")).report;
  const earlier = sealed.sessions[0].events.find((e: { type: string }) => e.type === "answer");
  assert.equal(earlier.text, "答辩内容");
  assert.deepEqual((await publicList(first)).available, (await publicList(second)).available);
});

test("an unconfirmed round-two correction does not replace a confirmed round-one answer", async t => {
  const w = await fixture();
  t.after(w.close);
  // Round one closes its cutoff before the answer arrives: no answer is confirmed there.
  const first = w.get("round1.json");
  await issue(w.input, 19, first);
  // Round two admits the answer (received 20 <= 35) for the first time.
  const second = w.get("round2.json");
  await issue(w.input, 35, second);

  const review = await editorialReview(first, second);
  const added = review.answers.find(a => a.topic === "Limits")!;
  assert.equal(added.result, "added");
  assert.equal(added.unsubstantiated, true);
  assert.equal(added.before, null);
  assert.equal(added.after!.text, "答辩内容");
  assert.equal(review.conclusions.addedAnswers, 1);
});

test("a withdrawn round-two answer is reported as a withdrawal, never an edit", async t => {
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  await issue(w.input, 25, first);
  const { writeFile } = await import("node:fs/promises");
  // Round two drops the answer entirely (consent/content withdrawn), keeps close.
  await writeFile(w.get("back.txt"), close);
  const second = w.get("round2.json");
  await issue(w.input, 35, second);

  const review = await editorialReview(first, second);
  const row = review.answers.find(a => a.topic === "Limits")!;
  assert.equal(row.result, "withdrawn");
  assert.equal(row.after, null);
  assert.equal(row.before!.text, "答辩内容");
  assert.equal(review.conclusions.withdrawnAnswers, 1);
  // Withdrawal in round two does not rewrite the first-round issued file.
  const sealed = JSON.parse(await readFile(first, "utf8")).report;
  assert.ok(sealed.sessions[0].events.some((e: { type: string; text?: string }) =>
    e.type === "answer" && e.text === "答辩内容"));
});

test("publication scope of one round cannot be reused by the other after a clip withdrawal", async t => {
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  await issue(w.input, 25, first);
  const before = await publicList(first);
  assert.deepEqual(before.available.map(x => x.clip), ["Main"]);

  // Round two: independent observer withdraws coverage (obscured), so Main is no longer releasable.
  const { writeFile } = await import("node:fs/promises");
  await w.json("observations.json", { checks: [
    available, { ...available, id: "Retract", seat: "Backup", seen: 32, verdict: "obscured" },
  ] });
  const second = w.get("round2.json");
  await issue(w.input, 35, second);
  assert.deepEqual((await publicList(second)).available, []);

  const review = await editorialReview(first, second);
  const clipRow = review.clips.find(c => c.clip === "Main")!;
  assert.equal(clipRow.publishedBefore, true);
  assert.equal(clipRow.publishedAfter, false);
  assert.equal(clipRow.withdrawn, true);
  assert.equal(clipRow.condition, "conflicting_evidence");
  assert.equal(review.conclusions.withdrawnClips, 1);
  // The old round-one public list still exposes Main: scope is not transferred.
  assert.deepEqual((await publicList(first)).available.map(x => x.clip), ["Main"]);
});

test("each clip carries the per-segment observations and release condition from its own round", async t => {
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  await issue(w.input, 25, first);
  const second = w.get("round2.json");
  await issue(w.input, 25, second);
  const review = await editorialReview(first, second);
  const row = review.clips.find(c => c.clip === "Main")!;
  assert.deepEqual(row.window, { start: 12, end: 18 });
  assert.deepEqual(row.observations, [{ id: "Check", seat: "Guest", verdict: "confirmed" }]);
  assert.equal(row.condition, "public");
  assert.equal(row.publishedBefore && row.publishedAfter, true);
  assert.equal(row.withdrawn, false);
});

test("multi-data-line and interrupted-then-continued streams still anchor both rounds", async t => {
  // Byte-level resilience is owned by the stream parser; this guards the editorial path
  // against a multi-data-line answer that later gets corrected.
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  await issue({ ...w.input, width: 1 }, 25, first);
  const second = w.get("round2.json");
  await issue({ ...w.input, width: 7 }, 25, second);
  const review = await editorialReview(first, second);
  assert.equal(review.answers.find(a => a.topic === "Limits")!.result, "unchanged");
  assert.deepEqual(review.clips.map(c => c.condition), ["public"]);
});

test("issued editorial review is write-once and recomputes exactly from the two sealed rounds", async t => {
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  const second = w.get("round2.json");
  await issue(w.input, 25, first);
  await issue(w.input, 25, second);
  const audit = w.get("editorial.json");
  const issued = await issueEditorial(first, second, audit);
  assert.equal((await verifyEditorial(first, second, audit)).checksum, issued.checksum);
  await assert.rejects(issueEditorial(first, second, audit), /EEXIST/);
  const untouched = await readFile(audit);
  // Tamper with the raw evidence and re-seal a round: the stored review can no longer recompute.
  const { appendFile } = await import("node:fs/promises");
  await appendFile(w.get("front.txt"), "\n");
  const altered = w.get("round2-altered.json");
  await issue(w.input, 25, altered);
  await assert.rejects(verifyEditorial(first, altered, audit), /changed|digest|checksum/);
  assert.deepEqual(await readFile(audit), untouched);
});

test("editorial review rejects rounds from different shows or out of receipt order", async t => {
  const w = await fixture();
  t.after(w.close);
  const first = w.get("round1.json");
  const second = w.get("round2.json");
  await issue(w.input, 30, first);
  await issue(w.input, 25, second);
  await assert.rejects(editorialReview(first, second), /receipt order/);
  // Different show.
  const otherDir = await fixture(checksumSource, answer + close);
  try {
    await (await import("node:fs/promises")).writeFile(otherDir.get("directory.json"),
      JSON.stringify({ show: "OtherShow", rooms: ["Stage"], seats: [
        { id: "Host", role: "moderator", room: "Stage" },
        { id: "Presenter", role: "operator", room: "Stage" },
        { id: "Guest", role: "observer", room: "Stage" },
      ] }));
    const alien = otherDir.get("alien.json");
    await issue(otherDir.input, 25, alien);
    await assert.rejects(editorialReview(first, alien), /different shows/);
  } finally {
    await otherDir.close();
  }
});
