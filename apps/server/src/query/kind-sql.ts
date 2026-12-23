/** What decides the kind of a span's time, read from `spans` rows. */
import type { SpanFacts } from "./overview-compute.js";

/** The columns of {@link factsOfRow} for a `spans` row aliased `s`: five, to group by. */
export const factsSql = `s.kind,
              lower(coalesce(s.attributes->>'db.system.name', s.attributes->>'db.system')) AS db_system,
              (s.attributes ? 'messaging.system') AS messaging,
              (s.attributes ?| array['http.request.method', 'http.method', 'url.full']) AS http,
              (s.class_name IS NOT NULL OR s.attributes ? 'nestrix.component') AS nest`;

export interface FactsRow {
  kind: string;
  db_system: string | null;
  messaging: boolean;
  http: boolean;
  nest: boolean;
}

export function factsOfRow(r: FactsRow): SpanFacts {
  return {
    kind: r.kind,
    dbSystem:
      r.db_system === null || r.db_system === "" ? undefined : r.db_system,
    messaging: r.messaging,
    http: r.http,
    nest: r.nest,
  };
}
