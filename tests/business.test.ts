import test from "node:test";
import assert from "node:assert/strict";
import { consume } from "../src/stream/framing.js";
import { cleanText, parseRecord, recordKey } from "../src/program/events.js";
import { inventory, openProgram, typed } from "../src/program/intake.js";
import { areaLedger, compareSources, issueWindow } from "../src/program/ledger.js";
import { assembleBoard, boardDiff } from "../src/signs/boards.js";
import { captionHash, captionHistory, compareLanguages } from "../src/signs/localized.js";
import { routeSchedule } from "../src/signs/calendar.js";
import { editorHistory, issueRegister, routeHistory, shutdownReport } from "../src/signs/reports.js";
import { explainDisplay, overlappingDisplays, routeHandoff } from "../src/signs/explain.js";
import { stopSummary, walkSchedule } from "../src/signs/sweep.js";
import { buildTimeline } from "../src/signs/timeline.js";
import { area, layout, parts, program, project, window } from "../examples/fixtures.js";

test("strict categories are scoped to the exact typed record", () => {
  const p = project();
  assert.deepEqual(parseRecord(p.route), p.route);
  assert.deepEqual(parseRecord(p.event), p.event);
  assert.deepEqual(parseRecord(p.first), p.first);
  assert.deepEqual(parseRecord(p.c1), p.c1);
  assert.deepEqual(parseRecord(p.closure), p.closure);
  assert.equal(recordKey(p.route), "peak/route/1");
  assert.equal(recordKey(p.c1), "peak/review/show/1/zh");
  assert.equal(recordKey(p.closure), "peak/closure/south-gate/1");
  assert.throws(() => parseRecord({ ...p.route, stops: ["ridge", "ridge"] }), /appears multiple/);
  assert.throws(() => parseRecord({ ...p.event, end: p.event.start }), /event end/);
  assert.throws(() => parseRecord({ ...p.first, locale: "it" }), /unknown caption locale/);
  assert.throws(() => parseRecord({ ...p.c2, result: "maybe" }), /invalid review/);
  assert.throws(() => parseRecord({ ...p.closure, note: 6 }), /unexpected record shape/);
  assert.throws(() => parseRecord([{ ...p.closure }]), /unexpected programme category/);
});

test("composed and decomposed visual characters are normalized without dropping valid non-ASCII", () => {
  assert.equal(cleanText("Cafe\u0301"), "Café");
  assert.equal(captionHash("Cafe\u0301"), captionHash("Café"));
  assert.equal(cleanText("🎐"), "🎐");
  for (const input of ["", "\u0000", "line\nnext", "\ud800", "山".repeat(161), 3]) {
    assert.throws(() => cleanText(input), /invalid display text/);
  }
});

test("schema diagnostics and framing diagnostics are retained by source", () => {
  const p = project();
  const invalid = Buffer.concat([Buffer.from("noise"), layout([p.route, { unknown: true }, p.event])]);
  const a = openProgram([{ id: "raw", data: consume("raw", [invalid]) }]);
  const view = inventory(a);
  assert.equal(view.accepted, 2);
  assert.equal(view.totalNotes, 2);
  assert.deepEqual(view.sources, [{ id: "raw", malformed: 1, bytes: invalid.length, typed: 2 }]);
  assert.deepEqual(view.notes.map(note => [note.source, note.kind]), [
    ["raw", "unframed"], ["raw", "unexpected programme category"],
  ]);
  assert.equal(issueWindow(a, "raw", 0, 1).known, true);
  const summary = issueWindow(a, "raw", 0, 1);
  if (summary.known) {
    assert.equal(summary.omitted, 1);
    assert.equal(summary.available, 2);
  }
  assert.deepEqual(issueWindow(a, "ghost", 0, 1), { source: "ghost", known: false, entries: [], total: 0 });
});

test("readback of matching copies preserves witnesses but holds conflicting input", () => {
  const p = project();
  const data = program([p.route, p.event], [p.first, p.second, p.c1, p.c2, p.route]);
  const route = typed(data, area, "route")[0];
  assert.equal(route.origins.length, 2);
  assert.deepEqual(route.origins.map(x => x.source), ["editors", "route"]);
  const rival = program([p.route, p.event], [p.first, p.second, p.c1, p.c2, { ...p.route, name: "另外一线" }]);
  assert.equal(typed(rival, area, "route").length, 0);
  assert.deepEqual(inventory(rival).controversial, ["peak/route/1"]);
  const ledger = areaLedger(rival, area, "route", 1);
  assert.equal(ledger.contested, 1);
  assert.equal(ledger.rows[0].accepted, null);
  assert.equal(ledger.rows[0].candidates.length, 2);
  assert.equal(routeHistory(rival, area)[0].state, "contested");
  const delta = compareSources(data, rival, area, 4);
  assert.deepEqual(delta.groups, { "now-contested": 1 });
});

test("fallback applies solely to a language still awaiting original review", () => {
  const p = project();
  const initial = assembleBoard(p.programs(1), area, 1, ...window, ["yue", "en", "zh", "en"]);
  assert.deepEqual(initial.locales, ["en", "yue", "zh"]);
  assert.deepEqual(initial.notices.map(row => [row.requested, row.language, row.fallback]),
    [["en", "en", false], ["yue", "zh", true], ["zh", "zh", false]]);
  assert.deepEqual(initial.unavailable, []);
  const stale = program([p.route, p.event], [p.first, p.second, p.c1, { ...p.c2, textHash: captionHash("different") }]);
  const held = assembleBoard(stale, area, 1, ...window, ["en"]);
  assert.deepEqual(held.notices, []);
  assert.equal(held.unavailable[0].cause, "caption stale");
  const explained = explainDisplay(stale, area, 1, ...window, "show", "en");
  assert.equal(explained.found, true);
  if (explained.found) {
    assert.equal(explained.publicText, null);
    assert.equal(explained.requested.status, "stale");
    assert.equal(explained.fallback, null);
    assert.ok(explained.evidence.length > 1);
  }
});

test("review decisions preserve distinct holds for absent, returned and conflicted evidence", () => {
  const p = project();
  const cases = [
    { items: [p.second, p.c1], state: "approved" },
    { items: [p.second, p.c1, { ...p.c2, result: "return" }], state: "returned" },
    { items: [p.second, p.c1, p.c2, { ...p.c2, reviewer: "other-editor" }], state: "contested" },
    { items: [p.second, p.c1, { ...p.c2, reviewer: p.second.author }], state: "same-editor" },
  ];
  for (const { items, state } of cases) {
    const data = program([p.route, p.event], [p.first, ...items], 1);
    const view = assembleBoard(data, area, 1, ...window, ["en"]);
    if (state === "approved") {
      assert.equal(view.notices[0].fallback, true);
    } else {
      assert.equal(view.unavailable[0].cause, "caption " + state);
      assert.equal(view.notices.length, 0);
      assert.equal(editorHistory(data, area, "show", "en")[0].review?.status, state);
    }
  }
});

test("after a relocation obsolete route names and stops keep independent context", () => {
  const p = project();
  const newer = { ...p.route, revision: 2, name: "南侧路线", stops: ["lake", "hall"] };
  const data = program([p.route, p.event, newer], [p.first, p.c1]);
  const handoff = routeHandoff(data, area, 1, 2);
  assert.equal(handoff.valid, true);
  if (handoff.valid) {
    assert.deepEqual(handoff.moved, ["lake"]);
    assert.deepEqual(handoff.removed, ["ridge"]);
    assert.deepEqual(handoff.added, ["hall"]);
    assert.deepEqual(handoff.needsReview.map(row => row.display), ["show"]);
  }
  const plan = routeSchedule(data, area, 1, ...window);
  assert.equal(plan.events.length, 1);
  assert.equal(routeSchedule(data, area, 2, ...window).events.length, 0);
  assert.throws(() => routeHandoff(data, area, 2, 1), /older and newer/);
});

test("competing event revisions are held before a public audience sees wrong details", () => {
  const p = project();
  const other = { ...p.event, stop: "lake" };
  const input = program([p.route, p.event, other], [p.first, p.c1]);
  const result = assembleBoard(input, area, 1, ...window, ["zh"]);
  assert.equal(result.notices.length, 0);
  assert.equal(result.unavailable[0].cause, "different event records");
  assert.equal(result.unavailable[0].proofs.length, 2);
  assert.equal(captionHistory(input, area, "show")[0].contested, true);
  const before = assembleBoard(p.programs(), area, 1, ...window, ["zh"]);
  const delta = boardDiff(before, result, 1);
  assert.equal(delta.changes.removed, 1);
  assert.equal(delta.entries[0].id, "show/zh");
});

test("closures affect the same stop and half-open interval only", () => {
  const p = project();
  const data = program([p.route, p.event, p.closure], [p.first, p.second, p.c1, p.c2]);
  const rejected = routeSchedule(data, area, 1, 40, 90);
  assert.equal(rejected.events.length, 0);
  assert.equal(rejected.blocked[0].cause, "closed stop");
  const before = routeSchedule(data, area, 1, 40, 55);
  const after = routeSchedule(data, area, 1, 65, 90);
  assert.equal(before.events.length, 1);
  assert.equal(after.events.length, 1);
  assert.equal(shutdownReport(data, area, "ridge", 45, 58).notices[0].reason, p.closure.reason);
  assert.deepEqual(shutdownReport(data, area, "lake", 45, 58).notices, []);
});

test("timeline accounting bounds diagnostics while retaining all durations", () => {
  const p = project();
  const data = program([p.route, p.event, p.closure], [p.first, p.c1]);
  const timeline = walkSchedule(data, area, 1, ...window, "yue", 3);
  assert.deepEqual(timeline.totals, { openMinutes: 40, heldMinutes: 10, quietMinutes: 60, unavailableMinutes: 0 });
  assert.equal(timeline.spans.length, 3);
  assert.equal(timeline.omitted, 2);
  const stops = stopSummary(data, area, 1, ...window, "yue").stops;
  assert.equal(stops[0].stop, "ridge");
  assert.equal(stops[0].liveMinutes, 40);
  assert.equal(stops[0].fallbackMinutes, 40);
  assert.deepEqual(stops[0].notices, ["show"]);
  assert.ok(stops[0].proofs.length >= 4);
});

test("concurrent displays report narrow actual overlaps with separate copies", () => {
  const p = project();
  const a = { ...p.event, display: "overlap", start: 75, end: 100 };
  const b = { ...p.event, display: "next", start: 100, end: 120 };
  const c = { ...p.event, display: "different", stop: "lake", start: 70, end: 90 };
  const data = program([p.route, p.event, a, b, c], []);
  const view = overlappingDisplays(data, area, 1, ...window, 2);
  assert.equal(view.collisions, 1);
  assert.deepEqual(view.results.map(row => [row.stop, row.left, row.right, row.from, row.to]),
    [["ridge", "show", "overlap", 75, 90]]);
  assert.equal(view.usable, 2);
  assert.deepEqual(view.usableWindow.map(row => row.display).sort(), ["different", "next"]);
});

test("language and issue registers expose exact counts under paging", () => {
  const p = project();
  const extra = { ...p.event, display: "silent" };
  const data = program([p.route, p.event, extra], [p.first, p.c1, p.second, p.c2]);
  const lang = compareLanguages(data, area, "zh", "en", 1);
  assert.equal(lang.complete, 1);
  assert.equal(lang.incomplete, 1);
  assert.equal(lang.missing[0].display, "silent");
  const issues = issueRegister(data, area, 1, ...window, 1);
  assert.equal(issues.displaysAffected, 1);
  assert.equal(issues.broken, 3);
  assert.equal(issues.omitted, 2);
  assert.deepEqual(issues.byReason, { "caption pending": 3 });
  assert.throws(() => compareLanguages(data, area, "zh", "zh", 1), /choose|select/);
});

test("a relocation stands after the old stop closes and stale paperwork is superseded", () => {
  const p = project();
  const relocated = { ...p.event, revision: 2, stop: "lake" };
  const moveCaption = { ...p.first, revision: 2, text: "湖畔续演" };
  const moveReview = { ...p.c1, revision: 2, textHash: captionHash(moveCaption.text) };
  const dance = { ...p.event, display: "dance", start: 40, end: 90 };
  const danceCaption = { ...p.first, display: "dance", text: "岭上独舞" };
  const danceReview = { ...p.c1, display: "dance", textHash: captionHash(danceCaption.text) };
  const data = program([p.route, p.event, relocated, dance, p.closure],
    [p.first, p.c1, moveCaption, moveReview, danceCaption, danceReview]);
  // Before the closure only revision 2 at the lake is current; revision 1 paperwork is superseded
  const before = routeSchedule(data, area, 1, 40, 55);
  assert.deepEqual(before.events.map(row => [row.record.display, row.record.revision, row.record.stop]).sort(),
    [["dance", 1, "ridge"], ["show", 2, "lake"]]);
  assert.equal(before.blocked.length, 0);
  // During the ridge closure the lake performance stays open while the ridge display is rerouted
  const during = walkSchedule(data, area, 1, 40, 90, "zh", 200);
  const heldSpans = during.spans.filter(span => span.held.length);
  assert.deepEqual(heldSpans.map(span => [span.from, span.until, span.held]),
    [[55, 65, [{ slot: "dance", reason: "closed stop" }]]]);
  assert.deepEqual(during.totals, { openMinutes: 40, heldMinutes: 10, quietMinutes: 0, unavailableMinutes: 0 });
  // The moved show remains visible throughout, including the closure window
  const closureWindow = routeSchedule(data, area, 1, 55, 65);
  assert.deepEqual(closureWindow.events.map(row => [row.record.display, row.record.stop]),
    [["show", "lake"]]);
  assert.deepEqual(closureWindow.blocked.map(row => [row.display, row.cause]), [["dance", "closed stop"]]);
  // A second independent stop keeps its own parallel programme untouched
  const choir = { ...p.event, display: "choir", stop: "lake", start: 55, end: 65 };
  const choirCaption = { ...p.first, display: "choir", text: "湖边和声" };
  const choirReview = { ...p.c1, display: "choir", textHash: captionHash(choirCaption.text) };
  const twin = program([p.route, p.event, relocated, dance, choir, p.closure],
    [moveCaption, moveReview, danceCaption, danceReview, choirCaption, choirReview]);
  const view = routeSchedule(twin, area, 1, 55, 65);
  assert.deepEqual(view.events.map(row => row.record.display).sort(), ["choir", "show"]);
});

test("the timeline never throws past two hundred boundaries and keeps exact totals", () => {
  const p = project();
  const records: unknown[] = [p.route];
  for (let i = 0; i < 250; i++) {
    records.push({ ...p.event, display: "d" + i, start: 10 + i, end: 12 + i });
  }
  const data = program(records, []);
  const walk = walkSchedule(data, area, 1, 0, 400, "zh", 200);
  assert.equal(walk.spans.length, 200);
  assert.ok(walk.omitted > 0);
  const sums = walk.totals;
  assert.equal(sums.openMinutes + sums.heldMinutes + sums.quietMinutes + sums.unavailableMinutes, 400);
  // The full engine still carries every interval behind the page boundary
  const full = buildTimeline(data, area, 1, 0, 400, ["zh"]);
  assert.ok(full.spans.length > 200);
  assert.equal(full.totals.heldMinutes, sums.heldMinutes);
});

test("stop summaries account for intervals beyond the two hundred span page", () => {
  const p = project();
  const records: unknown[] = [p.route];
  const captions: unknown[] = [];
  for (let i = 0; i < 150; i++) {
    const display = "d" + i;
    records.push({ ...p.event, display, start: 10 + i * 2, end: 11 + i * 2 });
    if (i % 2 === 0) {
      const caption = { ...p.first, display, text: "文本" + i };
      captions.push(caption, { ...p.c1, display, textHash: captionHash(caption.text) });
    }
  }
  const data = program(records, captions);
  const summary = stopSummary(data, area, 1, 0, 320, "zh");
  assert.equal(summary.stops[0].liveMinutes, 75);
  assert.equal(summary.stops[0].notices.length, 75);
});

test("competing closure paperwork holds only the disputed interval, not the replacement event", () => {
  const p = project();
  const relocated = { ...p.event, revision: 2, stop: "lake" };
  const moveCaption = { ...p.first, revision: 2, text: "湖畔续演" };
  const moveReview = { ...p.c1, revision: 2, textHash: captionHash(moveCaption.text) };
  const dance = { ...p.event, display: "dance", start: 40, end: 90 };
  const danceCaption = { ...p.first, display: "dance", text: "岭上独舞" };
  const danceReview = { ...p.c1, display: "dance", textHash: captionHash(danceCaption.text) };
  const rivalClosure = { ...p.closure, reason: "另一份通知", start: 50, end: 70 };
  const contested = openProgram([
    { id: "route", data: consume("route", [layout([p.route, p.event, relocated, dance, p.closure])]) },
    { id: "editors", data: consume("editors",
      [layout([moveCaption, moveReview, danceCaption, danceReview, rivalClosure])]) },
  ]);
  const walk = walkSchedule(contested, area, 1, 40, 90, "zh", 200);
  assert.deepEqual(walk.spans.filter(span => span.held.length)
    .map(span => [span.from, span.until, span.held[0].reason]),
    [[50, 70, "closed stop"]]);
  assert.equal(walk.totals.heldMinutes, 20);
  assert.equal(walk.totals.openMinutes, 30);
  // The replacement event at the independent stop stays open for the whole disputed window
  assert.deepEqual(routeSchedule(contested, area, 1, 50, 70).events
    .map(row => [row.record.display, row.record.stop]), [["show", "lake"]]);
  // A single accepted closure keeps the narrower ten-minute hold
  const plain = program([p.route, p.event, relocated, dance, p.closure],
    [moveCaption, moveReview, danceCaption, danceReview]);
  assert.equal(walkSchedule(plain, area, 1, 40, 90, "zh", 200).totals.heldMinutes, 10);
});

test("six thousand events page to two hundred spans with totals covering the whole window", () => {
  const p = project();
  const records: unknown[] = [{ ...p.route, stops: ["ridge", "lake"] }];
  const captions: unknown[] = [];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 6000; i++) {
    const start = Math.floor(rnd() * 43100);
    records.push({ kind: "event", area, routeRevision: 1, revision: 1, display: "show-" + i,
      stop: i % 2 ? "ridge" : "lake", start, end: start + 2 + Math.floor(rnd() * 60) });
    if (i % 3 === 0) {
      const caption = { ...p.first, display: "show-" + i, text: "节目" + i + "🎐" };
      captions.push(caption, { ...p.c1, display: "show-" + i, textHash: captionHash(caption.text) });
    }
  }
  const data = program(records, captions);
  const walk = walkSchedule(data, area, 1, 0, 43200, "zh", 200);
  assert.equal(walk.spans.length, 200);
  const totals = walk.totals;
  assert.equal(totals.openMinutes + totals.heldMinutes + totals.quietMinutes + totals.unavailableMinutes, 43200);
  assert.equal(walk.omitted, buildTimeline(data, area, 1, 0, 43200, ["zh"]).spans.length - 200);
});

test("byte splits through labels, length digits and multibyte text never change the timeline", () => {
  const p = project();
  const records: unknown[] = [p.route, p.closure];
  const captions: unknown[] = [p.first, p.c1];
  for (let i = 0; i < 220; i++) {
    const display = "show-" + i;
    records.push({ ...p.event, display, start: 10 + i, end: 13 + i });
    const caption = { ...p.first, display, text: "山地字幕" + i + "🎐" };
    captions.push(caption, { ...p.c1, display, textHash: captionHash(caption.text) });
  }
  const streamA = layout(records);
  const streamB = layout(captions);
  const whole = openProgram([
    { id: "route", data: consume("route", [streamA]) },
    { id: "editors", data: consume("editors", [streamB]) },
  ]);
  const expected = walkSchedule(whole, area, 1, 0, 400, "zh", 200);
  // 1- and 3-byte chunks guarantee cuts inside UTF-8 sequences, length digits and labels
  for (const chunk of [1, 2, 3, 7, 64, 4096]) {
    const split = openProgram([
      { id: "route", data: consume("route", parts(streamA, chunk)) },
      { id: "editors", data: consume("editors", parts(streamB, chunk)) },
    ]);
    assert.deepEqual(walkSchedule(split, area, 1, 0, 400, "zh", 200), expected);
  }
});
