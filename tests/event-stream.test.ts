import assert from "node:assert/strict";
import { test } from "node:test";
import { EventStream, type Frame } from "../src/event-stream.js";

function scan(...chunks: Uint8Array[]) {
  const out: Frame[] = [];
  const input = new EventStream("stage", row => out.push(row));
  for (const chunk of chunks) input.push(chunk);
  input.finish();
  return out;
}

const frame = Buffer.from('event: step\r\nid: SessionD\r\ndata: {"caption":"答辩",\r\ndata: "minute":4}\r\n\r\n');

test("all cuts preserve the result, byte span and CRLF boundary", () => {
  const whole = scan(frame);
  assert.deepEqual(whole, [{ ok: true, source: "stage", begin: 0, end: frame.length,
    type: "step", id: "SessionD", data: { caption: "答辩", minute: 4 } }]);
  for (let i = 0; i <= frame.length; i++) {
    assert.deepEqual(scan(frame.subarray(0, i), frame.subarray(i)), whole);
  }
  assert.deepEqual(scan(...Array.from(frame, byte => Uint8Array.of(byte))), whole);
});

test("invalid frames do not carry type or data to the next event", () => {
  const first = Buffer.from("event: answer\nid: SessionD\nid: SessionE\ndata: {}\n\n");
  const malformed = Buffer.from("event: close\nid: SessionD\ndata: {\n\n");
  const result = scan(first, malformed, frame);
  assert.equal(result.length, 3);
  assert.ok(!result[0].ok && result[0].reason === "invalid event id");
  assert.ok(!result[1].ok && result[1].reason === "invalid event JSON");
  assert.ok(result[2].ok && result[2].begin === first.length + malformed.length);
  const truncated = scan(frame.subarray(0, -2));
  assert.ok(!truncated[0].ok && /terminator/.test(truncated[0].reason));
});

test("a caption spread over data lines survives every split and joins with CRLF", () => {
  const spoken = Buffer.from('event: answer\r\nid: SessionD\r\ndata: {"topic":"Limits",\r\n' +
    'data: "text":"第一行",\r\ndata: "minute":4}\r\n\r\n');
  const whole = scan(spoken);
  assert.equal(whole.length, 1);
  assert.deepEqual(whole[0], { ok: true, source: "stage", begin: 0, end: spoken.length,
    type: "answer", id: "SessionD", data: { topic: "Limits", text: "第一行", minute: 4 } });
  for (let i = 0; i <= spoken.length; i++) {
    assert.deepEqual(scan(spoken.subarray(0, i), spoken.subarray(i)), whole);
  }
});

test("an unfinished supplement yields and the running programme after it is still read", () => {
  // A half-answer record with no blank terminator, immediately followed by the
  // next item of the programme that was already playing.
  const supplement = Buffer.from('event: answer\nid: Demo\ndata: {"topic":"Limits",\n');
  const running = Buffer.from('event: step\nid: Demo\ndata: {"sequence":2,"seat":"Presenter",' +
    '"tool":"Graph","result":"done","note":"节目继续","minute":15,"received":15}\n\n');
  const found = scan(Buffer.concat([supplement, running]));
  assert.equal(found.length, 2);
  assert.deepEqual(found[0], { ok: false, source: "stage", begin: 0, end: supplement.length,
    reason: "event missing blank terminator" });
  assert.deepEqual(found[1], { ok: true, source: "stage", begin: supplement.length,
    end: supplement.length + running.length, type: "step", id: "Demo",
    data: { sequence: 2, seat: "Presenter", tool: "Graph", result: "done", note: "节目继续",
      minute: 15, received: 15 } });
});
