import { id, integer, time, revision, type Locale, type Proof, type Closure, type Event, type Item } from "../program/events.js";
import { origins, type Program, typed } from "../program/intake.js";
import { localeReview } from "./localized.js";
import { closures, routeSchedule } from "./calendar.js";

export interface OpenRow {
  slot: string;
  stop: string;
  language: Locale;
  fallback: boolean;
  witnesses: Proof[];
}
export interface HeldRow {
  slot: string;
  reason: string;
  proofs: Proof[];
}
export interface TimelineSpan {
  from: number;
  until: number;
  open: OpenRow[];
  held: HeldRow[];
  /** Union of every row's witnesses/proofs, kept sorted and deduplicated. */
  evidence: Proof[];
}
export interface TimelineTotals {
  openMinutes: number;
  heldMinutes: number;
  quietMinutes: number;
  unavailableMinutes: number;
}
export interface Timeline {
  notices: string[];
  spans: TimelineSpan[];
  totals: TimelineTotals;
}

const intersects = (left: { start: number; end: number }, right: { start: number; end: number }) =>
  left.start < right.end && right.start < left.end;
const clip = (start: number, end: number, low: number, high: number) =>
  [Math.max(start, low), Math.min(end, high)] as const;

interface EffectRange {
  start: number;
  end: number;
  reason: string;
  origins: Proof[];
}
interface StopEffect {
  ranges: EffectRange[];
}

/**
 * Point-level closure effects per stop, mirroring calendar.closures section by
 * section. Used only to decide which elementary minutes are actually closed;
 * the auditable evidence for a span comes from closures() evaluated on that
 * span's own window, exactly as the board does.
 */
function closureEffects(data: Program, area: string, low: number, high: number) {
  const byStop = new Map<string, StopEffect>();
  const accepted = typed(data, area, "closure");
  const sections = new Map<string, Set<string>>();
  const registerScope = (stop: string, section: string) => {
    const scopes = sections.get(stop) ?? new Set<string>();
    scopes.add(section);
    sections.set(stop, scopes);
  };
  for (const item of accepted) {
    registerScope(item.record.stop, item.record.section);
  }
  const contested = Array.from(data.conflicting)
    .filter(([key, variants]) => key.startsWith(area + "/closure/")
      && variants.every(item => item.record.kind === "closure"))
    .map(([, variants]) => variants as Item<Closure>[]);
  for (const group of contested) {
    for (const item of group) {
      registerScope(item.record.stop, item.record.section);
    }
  }
  const addEffect = (stop: string, range: EffectRange) => {
    const effect = byStop.get(stop) ?? { ranges: [] };
    effect.ranges.push(range);
    byStop.set(stop, effect);
  };
  for (const [stop, scopes] of sections) {
    for (const section of scopes) {
      const eligible = accepted.filter(item => item.record.section === section);
      const highest = eligible.reduce((max, item) => Math.max(max, item.record.revision), 0);
      const groups = contested.filter(group => group[0].record.section === section);
      const disputed = groups.filter(group => group.some(item => item.record.revision >= highest
        && item.record.stop === stop && intersects(item.record, { start: low, end: high })));
      if (disputed.length) {
        for (const group of disputed) {
          for (const item of group) {
            if (item.record.stop !== stop || !intersects(item.record, { start: low, end: high })) {
              continue;
            }
            const [start, end] = clip(item.record.start, item.record.end, low, high);
            addEffect(stop, { start, end, reason: "closure contested",
              origins: origins(group.flatMap(row => row.origins)) });
          }
        }
        continue;
      }
      const row = eligible.find(item => item.record.revision === highest);
      if (row && row.record.stop === stop && intersects(row.record, { start: low, end: high })) {
        const [start, end] = clip(row.record.start, row.record.end, low, high);
        addEffect(stop, { start, end, reason: row.record.reason, origins: origins(row.origins) });
      }
    }
  }
  for (const effect of byStop.values()) {
    effect.ranges.sort((a, b) => a.start - b.start || a.end - b.end || a.reason.localeCompare(b.reason, "en"));
  }
  return byStop;
}

function effectAt(effect: StopEffect | undefined, at: number) {
  if (!effect) {
    return null;
  }
  const active = effect.ranges.filter(range => range.start <= at && at < range.end);
  return active.length ? active : null;
}

interface OpenSegment {
  kind: "open";
  start: number;
  end: number;
  display: string;
  revision: number;
  stop: string;
  requested: Locale;
  language: Locale;
  fallback: boolean;
  origins: Proof[];
}
interface HeldSegment {
  kind: "held";
  start: number;
  end: number;
  display: string;
  revision: number;
  requested: Locale | null;
  reason: string;
  origins: Proof[];
}
type Segment = OpenSegment | HeldSegment;

const spanKey = (span: TimelineSpan) =>
  JSON.stringify(span.open) + "\n" + JSON.stringify(span.held) + "\n" + JSON.stringify(span.evidence);

/**
 * Full timeline for one route revision and query window. Every boundary in the
 * material becomes a sweep point, so totals stay exact regardless of how many
 * intervals result; callers page the merged spans independently.
 */
export function buildTimeline(data: Program, area: string, version: number, low: number, high: number, locales: Locale[]): Timeline {
  id(area);
  revision(version);
  time(low);
  integer(high, low + 1, 43_200, "schedule end");
  const chosen = Array.from(new Set(locales)).sort() as Locale[];
  if (!chosen.length || chosen.some(lang => lang !== "zh" && lang !== "en" && lang !== "yue")) {
    throw new RangeError("invalid board language selection");
  }
  const header = routeSchedule(data, area, version, low, high);
  if (!header.route) {
    return { notices: header.notices, spans: [{ from: low, until: high, open: [], held: [], evidence: [] }],
      totals: { openMinutes: 0, heldMinutes: 0, quietMinutes: 0, unavailableMinutes: high - low } };
  }
  const route = header.route;
  const points = new Set<number>([low, high]);
  const note = (start: number, end: number) => {
    if (start < high && end > low) {
      points.add(Math.max(low, start));
      points.add(Math.min(high, end));
    }
  };
  const acceptedEvents = typed(data, area, "event");
  for (const item of acceptedEvents) {
    note(item.record.start, item.record.end);
  }
  for (const item of typed(data, area, "closure")) {
    note(item.record.start, item.record.end);
  }
  for (const variants of data.conflicting.values()) {
    for (const { record } of variants) {
      if (record.area === area && (record.kind === "event" || record.kind === "closure")) {
        note(record.start, record.end);
      }
    }
  }
  const effects = closureEffects(data, area, low, high);
  const closureCache = new Map<string, ReturnType<typeof closures>>();
  const windowClosures = (stop: string, from: number, to: number) => {
    const key = stop + "|" + from + "|" + to;
    let found = closureCache.get(key);
    if (!found) {
      found = closures(data, area, stop, from, to);
      closureCache.set(key, found);
    }
    return found;
  };
  const segments: Segment[] = [];
  const boundaries = Array.from(points).sort((a, b) => a - b);
  const indexAt = new Map(boundaries.map((point, index) => [point, index]));
  const acceptedByDisplay = new Map<string, Item<Event>[]>();
  for (const item of acceptedEvents) {
    const group = acceptedByDisplay.get(item.record.display) ?? [];
    group.push(item);
    acceptedByDisplay.set(item.record.display, group);
  }

  // Contested event variants hold their whole (clipped) interval first, matching
  // the "different event records" branch of routeSchedule.
  const debated = new Set<string>();
  for (const [key, variants] of data.conflicting) {
    if (!key.startsWith(area + "/event/")) {
      continue;
    }
    const events = variants.filter((item): item is Item<Event> => item.record.kind === "event");
    if (!events.some(item => item.record.routeRevision === version
      && intersects(item.record, { start: low, end: high }))) {
      continue;
    }
    const model = events[0].record;
    const latestAccepted = (acceptedByDisplay.get(model.display) ?? [])
      .reduce((max, item) => Math.max(max, item.record.revision), 0);
    if (model.revision < latestAccepted) {
      continue;
    }
    debated.add(model.display);
    const variantOrigins = origins(variants.flatMap(row => row.origins));
    let coverStart = high;
    let coverEnd = low;
    for (const item of events) {
      if (!intersects(item.record, { start: low, end: high })) {
        continue;
      }
      const [start, end] = clip(item.record.start, item.record.end, low, high);
      coverStart = Math.min(coverStart, start);
      coverEnd = Math.max(coverEnd, end);
    }
    if (coverEnd > coverStart) {
      // One blocked row over the disputed period, citing every contested variant.
      segments.push({ kind: "held", start: coverStart, end: coverEnd, display: model.display,
        revision: model.revision, requested: null, reason: "different event records",
        origins: variantOrigins });
    }
  }

  for (const [display, records] of acceptedByDisplay) {
    if (debated.has(display)) {
      continue;
    }
    const latest = records.reduce((a, b) => a.record.revision > b.record.revision ? a : b);
    const event = latest.record;
    if (event.routeRevision !== version || !intersects(event, { start: low, end: high })) {
      continue;
    }
    const [eventStart, eventEnd] = clip(event.start, event.end, low, high);
    const baseOrigins = () => origins([...route.origins, ...latest.origins]);
    if (!route.record.stops.includes(event.stop)) {
      // Structural holds cover the whole event record; the sweep window itself
      // is bounded by [low, high], so points outside the query are never read.
      segments.push({ kind: "held", start: event.start, end: event.end, display, revision: event.revision,
        requested: null, reason: "stop outside route", origins: baseOrigins() });
      continue;
    }
    // Which elementary windows of this event are closed at the point level.
    const stopEffect = effects.get(event.stop);
    const covered: { from: number; to: number; closed: boolean }[] = [];
    const first = indexAt.get(eventStart)!;
    const last = indexAt.get(eventEnd)!;
    for (let i = first + 1; i <= last; i++) {
      const wFrom = boundaries[i - 1];
      const wTo = boundaries[i];
      covered.push({ from: wFrom, to: wTo, closed: !!effectAt(stopEffect, wFrom) });
    }
    const hasClosed = covered.some(window => window.closed);
    if (!hasClosed) {
      // No closure touches the event: caption/open handling over its full interval.
      pushCaptionSegments(event, latest, eventStart, eventEnd);
      continue;
    }
    // Closed windows are held with the exact proofs closures() returns for that
    // window; open windows keep normal caption review. Adjacent held windows
    // coalesce during the sweep, reproducing any wider board window.
    for (const window of covered) {
      if (window.closed) {
        const rows = windowClosures(event.stop, window.from, window.to);
        segments.push({ kind: "held", start: window.from, end: window.to,
          display, revision: event.revision, requested: null, reason: "closed stop",
          origins: origins([...latest.origins, ...rows.flatMap(row => row.origins)]) });
      } else {
        pushCaptionSegments(event, latest, window.from, window.to);
      }
    }
  }

  function pushCaptionSegments(event: Event, latest: Item<Event>, from: number, to: number) {
    for (const requested of chosen) {
      const review = localeReview(data, event, requested);
      const fallback = requested !== "zh" && review.status === "pending"
        ? localeReview(data, event, "zh") : null;
      const rendered = review.status === "approved" ? review
        : fallback?.status === "approved" ? fallback : null;
      if (!rendered) {
        // Caption holds cite the event and review material only; route witnesses
        // appear solely on notices that actually render.
        const heldOrigins = origins([...latest.origins, ...review.origins, ...(fallback?.origins ?? [])]);
        segments.push({ kind: "held", start: from, end: to, display: event.display, revision: event.revision,
          requested, reason: "caption " + review.status, origins: heldOrigins });
        continue;
      }
      const segmentOrigins = origins([...route.origins, ...latest.origins, ...review.origins,
        ...(fallback?.origins ?? [])]);
      segments.push({ kind: "open", start: from, end: to, display: event.display, revision: event.revision,
        stop: event.stop, requested, language: rendered.locale, fallback: rendered.locale !== requested,
        origins: segmentOrigins });
    }
  }

  const spans: TimelineSpan[] = [];
  const totals: TimelineTotals = { openMinutes: 0, heldMinutes: 0, quietMinutes: 0, unavailableMinutes: 0 };
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i - 1];
    const end = boundaries[i];
    const at = start;
    const openRows: OpenRow[] = [];
    const heldRows = new Map<string, { row: HeldRow; origins: Proof[] }>();
    for (const segment of segments) {
      if (segment.start > at || segment.end <= at) {
        continue;
      }
      if (segment.kind === "open") {
        openRows.push({ slot: segment.display, stop: segment.stop,
          language: segment.language, fallback: segment.fallback, witnesses: segment.origins });
      } else {
        const key = segment.display + "|" + segment.reason + "|" + (segment.requested ?? "");
        const current = heldRows.get(key);
        if (current) {
          // The board keeps one blocked row per display/cause(/language) and
          // unions the witnesses from every record that produced the hold.
          current.origins = origins([...current.origins, ...segment.origins]);
        } else {
          heldRows.set(key, { row: { slot: segment.display, reason: segment.reason, proofs: segment.origins },
            origins: segment.origins });
        }
      }
    }
    const open = openRows
      .sort((a, b) => a.slot.localeCompare(b.slot, "en") || a.stop.localeCompare(b.stop, "en")
        || a.language.localeCompare(b.language, "en") || Number(a.fallback) - Number(b.fallback));
    const held = Array.from(heldRows.values())
      .map(entry => entry.row)
      .sort((a, b) => a.slot.localeCompare(b.slot, "en") || a.reason.localeCompare(b.reason, "en"));
    const evidence = origins([
      ...openRows.flatMap(row => row.witnesses),
      ...Array.from(heldRows.values()).flatMap(entry => entry.origins),
    ]);
    // Refresh each held row's proof list after coalescing within this interval.
    for (const entry of heldRows.values()) {
      entry.row.proofs = entry.origins;
    }
    const minutes = end - start;
    const category = header.notices.length ? "unavailableMinutes"
      : held.length ? "heldMinutes" : open.length ? "openMinutes" : "quietMinutes";
    totals[category] += minutes;
    const span: TimelineSpan = { from: start, until: end, open, held, evidence };
    const previous = spans.at(-1);
    if (previous && spanKey(previous) === spanKey(span)) {
      previous.until = end;
    } else {
      spans.push(span);
    }
  }
  return { notices: header.notices, spans, totals };
}
