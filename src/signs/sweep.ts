import { id, integer, time, type Locale, type Proof } from "../program/events.js";
import { origins, type Program } from "../program/intake.js";
import { buildTimeline, type TimelineSpan } from "./timeline.js";

export function walkSchedule(program: Program, area: string, version: number, from: number, to: number, lang: Locale, limit: number) {
  id(area);
  time(from);
  integer(to, from + 1, 43200, "schedule end");
  integer(limit, 1, 200, "window cap");
  const timeline = buildTimeline(program, area, version, from, to, [lang]);
  const spans = timeline.spans.map(span => ({
    from: span.from,
    until: span.until,
    open: span.open.map(row => ({ slot: row.slot, stop: row.stop, language: row.language, fallback: row.fallback })),
    held: span.held.map(row => ({ slot: row.slot, reason: row.reason })),
    evidence: span.evidence,
  }));
  return { area, version, lang, from, to, totals: timeline.totals,
    spans: spans.slice(0, limit),
    omitted: Math.max(0, spans.length - limit) };
}

export function stopSummary(program: Program, area: string, version: number, from: number, to: number, lang: Locale) {
  id(area);
  time(from);
  integer(to, from + 1, 43200, "schedule end");
  const timeline = buildTimeline(program, area, version, from, to, [lang]);
  const heldMinutes = timeline.totals.heldMinutes;
  const quietMinutes = timeline.totals.quietMinutes;
  const stops = new Map<string, { liveMinutes: number; fallbackMinutes: number; notices: Set<string>; proofs: Proof[] }>();
  for (const span of timeline.spans) {
    const byStop = new Map<string, TimelineSpan["open"]>();
    for (const row of span.open) {
      const found = byStop.get(row.stop) ?? [];
      found.push(row);
      byStop.set(row.stop, found);
    }
    for (const [name, rows] of byStop) {
      let statistics = stops.get(name);
      if (!statistics) {
        statistics = { liveMinutes: 0, fallbackMinutes: 0, notices: new Set(), proofs: [] };
        stops.set(name, statistics);
      }
      const minutes = span.until - span.from;
      statistics.liveMinutes += minutes;
      if (rows.some(row => row.fallback)) {
        statistics.fallbackMinutes += minutes;
      }
      for (const row of rows) {
        statistics.notices.add(row.slot);
        statistics.proofs.push(...row.witnesses);
      }
    }
  }
  return { area, version, lang, stopped: heldMinutes, quiet: quietMinutes,
    stops: Array.from(stops).sort(([a], [b]) => a.localeCompare(b, "en")).map(([stop, statistics]) => ({
      stop, ...statistics, notices: Array.from(statistics.notices).sort(), proofs: origins(statistics.proofs),
    })) };
}
