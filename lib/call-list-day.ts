const londonDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
});

export function completedCallsToday<T extends {
  state?: string; scored?: boolean; ended_at?: string | null; created_at: string;
}>(calls: T[], now = Date.now()) {
  const day = londonDay.format(now);
  return calls.map(call => {
    const state = call.state || (call.scored === false ? "unrecorded" : "scored");
    const end = call.ended_at || (state === "scored" ? call.created_at : null);
    // Supabase stores some older session timestamps without an offset; those
    // writers have always persisted UTC. Don't reinterpret them as device time.
    const iso = end?.replace(" ", "T");
    const parsed = iso ? Date.parse(iso.includes("T") && !/(?:Z|[+-]\d\d(?::?\d\d)?)$/i.test(iso) ? iso + "Z" : iso) : NaN;
    return { call, state, parsed };
  }).filter(({ state, parsed }) => (
    ["scored", "summarising", "failed"].includes(state) &&
    Number.isFinite(parsed) && parsed <= now && londonDay.format(parsed) === day
  )).sort((a, b) => b.parsed - a.parsed).map(({ call }) => call);
}
