import type { Activity } from "./activity.js";

export interface Seat {
  id: string;
  room: string;
  role: "operator" | "moderator" | "observer";
}

export interface Rejected {
  session: string;
  sequence: number;
  round?: number;
  span: Activity["span"];
  reason: string;
}

export interface RoundClosure {
  round: number;
  outcome: "complete" | "abandoned" | "open";
  closure: { sequence: number; minute: number; span: Activity["span"] } | null;
}

export interface Session {
  id: string;
  events: Activity[];
  room: string;
  team: string;
  outcome: "complete" | "abandoned" | "open" | "disputed";
  // Present only once a session has more than one round, so a single-round
  // report keeps the exact shape earlier signed reports were issued with.
  rounds?: RoundClosure[];
}

function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function same(a: Activity, b: Activity) {
  const semantic = ({ span: _span, received: _received, ...data }: Activity) => JSON.stringify(data);
  return semantic(a) === semantic(b);
}

function accepts(seat: Seat, event: Activity) {
  if (event.type === "open" || event.type === "close" || event.type === "answer") return seat.role === "moderator";
  return seat.role === "operator";
}

export function assemble(events: readonly Activity[], seats: ReadonlyMap<string, Seat>, cutoff: number) {
  const bySession = new Map<string, Map<number, Map<number, Activity[]>>>();
  const rejected: Rejected[] = [];
  function refuse(event: Activity, reason: string) {
    const row: Rejected = { session: event.session, sequence: event.sequence, span: event.span, reason };
    if (event.round !== undefined && event.round !== 1) row.round = event.round;
    rejected.push(row);
  }
  for (const row of events) {
    if (row.received > cutoff) continue;
    const seat = seats.get(row.seat);
    if (!seat || !accepts(seat, row) || (row.type === "open" && seat.room !== row.room)) {
      refuse(row, "seat_not_authorized");
      continue;
    }
    // A later round may reopen the same session with its own sequence. It does
    // not collide with, or overwrite, the closure the earlier round reached.
    const round = row.round ?? 1;
    const rounds = bySession.get(row.session) ?? new Map<number, Map<number, Activity[]>>();
    const sequence = rounds.get(round) ?? new Map<number, Activity[]>();
    const copies = sequence.get(row.sequence) ?? [];
    copies.push(row);
    sequence.set(row.sequence, copies);
    rounds.set(round, sequence);
    bySession.set(row.session, rounds);
  }
  const sessions: Session[] = [];
  for (const id of [...bySession.keys()].sort(order)) {
    const chosen: Activity[] = [];
    const closures: RoundClosure[] = [];
    let dispute = false;
    let anchor: Session | undefined;
    for (const [round, rows] of [...bySession.get(id)!].sort(([a], [b]) => a - b)) {
      let ended = false;
      let roundDispute = false;
      let accepted = 0;
      for (const [index, copies] of [...rows].sort(([a], [b]) => a - b)) {
        copies.sort((a, b) => a.received - b.received || order(a.span.source, b.span.source)
          || a.span.begin - b.span.begin);
        const [first, ...rest] = copies;
        if (roundDispute || ended || index !== accepted + 1) {
          for (const row of copies) refuse(row, ended ? "after_close" : "sequence_unavailable");
          continue;
        }
        if (rest.some(row => !same(row, first))) {
          roundDispute = true;
          dispute = true;
          for (const row of copies) refuse(row, "sequence_disputed");
          continue;
        }
        for (const row of rest) refuse(row, "duplicate");
        const previous = chosen.at(-1);
        if (!anchor && first.type !== "open") {
          refuse(first, "session_context_mismatch");
          continue;
        }
        if (anchor && (first.type === "open" && accepted > 0
          || seats.get(first.seat)!.room !== anchor.room
          || previous && first.minute < previous.minute)) {
          refuse(first, "session_context_mismatch");
          continue;
        }
        if (first.type === "open") {
          if (!anchor) {
            anchor = { id, events: chosen, team: first.team, room: first.room, outcome: "open" };
          } else {
            anchor.outcome = "open";
          }
          closures.push({ round, outcome: "open", closure: null });
        }
        chosen.push(first);
        accepted++;
        if (first.type === "close") {
          const current = closures.find(item => item.round === round);
          if (current) {
            current.outcome = first.outcome;
            current.closure = { sequence: first.sequence, minute: first.minute, span: first.span };
          }
          anchor!.outcome = first.outcome;
          ended = true;
        }
      }
    }
    if (anchor) {
      if (dispute) anchor.outcome = "disputed";
      if (closures.length > 1) anchor.rounds = closures;
      sessions.push(anchor);
    }
  }
  return { sessions, rejected };
}
