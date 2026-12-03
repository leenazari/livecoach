import { markOwnCalendarAttendees, pickPrimaryAttendee } from "./calendar-subject.ts";

const domainOf = (email: string) => {
  const match = String(email || "").toLowerCase().match(/@([^@\s]+)$/);
  return match ? match[1] : "";
};

const cleanDomain = (value: string) =>
  String(value || "")
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .replace(/:\d+$/, "");

export type Attendee = {
  email?: string;
  displayName?: string;
  self?: boolean;
  organizer?: boolean;
  responseStatus?: string;
  resource?: boolean;
};

export type AttendeeConfig = {
  selfEmails?: Set<string>;
  internalDomains: Set<string>;
  internalCompanyId: string | null;
  contactEmailToCompany: Map<string, string>;
  companyByDomain: Map<string, string>;
  ambiguousEmails?: Set<string>;
  ambiguousDomains?: Set<string>;
  companyById?: Map<string, ExistingCalendarCompany>;
};

export type ExistingCalendarCompany = {
  id: string;
  name?: string | null;
  domain?: string | null;
  website?: string | null;
  owner_id?: string | null;
  profile?: Record<string, any> | null;
};

export type AttendeeEventContext = {
  title?: string | null;
};

export const PERSONAL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk",
  "yahoo.com", "yahoo.co.uk", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "gmx.com", "gmx.co.uk", "live.com",
  "live.co.uk", "msn.com", "btinternet.com", "sky.com", "mail.com", "zoho.com",
  "fastmail.com", "yandex.com", "qq.com", "163.com",
]);

function calendarGuests(attendees: Attendee[], config?: Pick<AttendeeConfig, "selfEmails">) {
  const byEmail = new Map<string, Attendee & { email: string }>();
  for (const attendee of markOwnCalendarAttendees(Array.isArray(attendees) ? attendees : [], config?.selfEmails)) {
    const email = String(attendee?.email || "").trim().toLowerCase();
    if (attendee?.self || attendee?.resource || attendee?.responseStatus === "declined" ||
        !/^[^@\s,;]+@[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(email)) continue;
    byEmail.set(email, { ...attendee, email });
  }
  return [...byEmail.values()];
}

const OWN_COMPANY_DOMAINS = new Set(["ai13.com", "interviewa.com"]);
const INTERNAL_MEETING = /^(?:(?:daily |team |dev(?:eloper)? )?(?:stand ?up)|team meeting|(?:(?:monthly|january|february|march|april|may|june|july|august|september|october|november|december) )?board meeting(?: interviewa)?)$/;
const RECRUITING_MEETING = /^(?:interview interview\b|(?:internship|intern|placement|candidate|job|recruitment) interview\b)/;

export function calendarNonClientKind(
  context: { title?: unknown; attendees?: Attendee[] | null },
  config?: Pick<AttendeeConfig, "selfEmails">,
): "internal" | "recruitment" | null {
  const title = String(context.title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (RECRUITING_MEETING.test(title)) return "recruitment";
  const guests = calendarGuests(context.attendees || [], config);
  if (INTERNAL_MEETING.test(title) || (guests.length && guests.every(a => OWN_COMPANY_DOMAINS.has(domainOf(a.email))))) {
    return "internal";
  }
  return null;
}

// Pick the organisation first. A title can name a company that sent several
// guests. Ties between people at that company must not make the referrer the
// client, nor do they tell us which of the company's guests is the lead.
function outsideWorkDomain(guests: ReturnType<typeof calendarGuests>, config: AttendeeConfig, title: unknown) {
  const domains = [...new Set(guests.map(a => domainOf(a.email))
    .filter(domain => !config.internalDomains.has(domain) && !PERSONAL_DOMAINS.has(domain)))];
  if (domains.length < 2) return { domain: domains[0] || null, conflict: false };
  const words = new Set(String(title || "").toLowerCase().split(/[^a-z0-9]+/)
    .filter(word => word.length >= 5 && !["about", "discussion", "meeting", "interview", "training", "update", "review", "product", "calendar", "business", "partner"].includes(word)));
  const matches = domains.filter(domain => {
    const label = domain.split(".")[0].replace(/-/g, "");
    return [...words].some(word => label.startsWith(word));
  });
  return { domain: matches.length === 1 ? matches[0] : null, conflict: matches.length > 1 };
}

export function calendarCompanyAttendees(attendees: Attendee[], config: AttendeeConfig, domain: string) {
  return calendarGuests(attendees, config).filter(attendee => domainOf(attendee.email) === domain);
}

// Existing calendar links normally represent a deliberate human choice and
// must not be replaced. The sole safe repair is a known internal/test
// placeholder attached to a meeting whose guests all point at one different
// work domain, including a direct meeting with a protected partner. This fixes
// stale auto-links without touching a genuine client link or guessing between
// different outside organisations.
export function shouldRepairStaleCalendarCompanyLink(
  existing: ExistingCalendarCompany | null | undefined,
  attendees: Attendee[],
  config: AttendeeConfig
): boolean {
  if (!existing?.id) return false;
  attendees = markOwnCalendarAttendees(attendees, config.selfEmails);
  const profile = existing.profile || {};
  const exclusionReason = String(
    (profile as any)?.pipeline_exclusion?.reason || ""
  ).toLowerCase();
  const domain = cleanDomain(String(existing.domain || ""));
  const internalPlaceholder =
    existing.id === config.internalCompanyId ||
    (profile as any)?.internal === true ||
    ((profile as any)?.pipeline_exclusion?.active === true &&
      exclusionReason.includes("internal"));
  const testPlaceholder =
    /^test(?:\s+client)?\b/i.test(String(existing.name || "").trim()) ||
    domain.endsWith(".example") ||
    (profile as any)?.test === true ||
    (profile as any)?.is_test === true;
  if (!internalPlaceholder && !testPlaceholder) return false;

  const outsideDomains = new Set(
    (attendees || [])
      .filter((attendee) => attendee?.email && !attendee.self)
      .map((attendee) => domainOf(String(attendee.email)))
      .filter(
        (attendeeDomain) =>
          attendeeDomain &&
          !config.internalDomains.has(attendeeDomain) &&
          !PERSONAL_DOMAINS.has(attendeeDomain)
      )
  );
  if (outsideDomains.size) {
    return outsideDomains.size === 1 && !outsideDomains.has(domain);
  }
  // Protected partner domains are excluded from OTHER clients' meetings, not
  // from direct meetings with that partner. Do not repair ambiguous mixed-
  // organisation meetings or infer a new partner record here.
  const guestDomains = new Set(
    (attendees || [])
      .filter((attendee) => attendee?.email && !attendee.self)
      .map((attendee) => domainOf(String(attendee.email)))
      .filter(Boolean)
  );
  const directCompany = inferLink(attendees, config).companyId;
  return guestDomains.size === 1 && !guestDomains.has(domain) &&
    Boolean(directCompany && directCompany !== existing.id);
}

function humanizeDomain(domain: string): string {
  const sld = (domain || "").split(".")[0] || domain;
  return sld
    .replace(/[-_]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function inferLink(
  attendees: Attendee[],
  config: AttendeeConfig,
  context: AttendeeEventContext = {}
): { companyId: string | null; isInternal: boolean } {
  const guests = calendarGuests(attendees, config);
  attendees = guests;
  const emails = guests.map(attendee => attendee.email);
  if (!emails.length) return { companyId: null, isInternal: false };

  const external = emails.filter(
    (email) => !config.internalDomains.has(domainOf(email))
  );
  if (!external.length) {
    // "Protected from influencing another client" does not mean "belongs to
    // our default internal company". Resolve a direct partner/internal meeting
    // by the actual person or one unambiguous guest organisation.
    const primary = pickPrimaryAttendee(attendees, {
      title: context.title,
      internalDomains: config.internalDomains,
    });
    if (primary) {
      if (config.ambiguousEmails?.has(primary.email)) return { companyId: null, isInternal: true };
      const companyId = config.contactEmailToCompany.get(primary.email) ||
        config.companyByDomain.get(domainOf(primary.email)) || null;
      return { companyId, isInternal: true };
    }
    const guestDomains = new Set(emails.map(domainOf));
    if (emails.some((email) => config.ambiguousEmails?.has(email))) return { companyId: null, isInternal: true };
    const matchedCompanies =
      emails.map((email) => config.contactEmailToCompany.get(email) ||
        config.companyByDomain.get(domainOf(email))).filter(Boolean);
    const companies = new Set(matchedCompanies);
    return {
      companyId: guestDomains.size === 1 && companies.size === 1 && matchedCompanies.length === emails.length
        ? Array.from(companies)[0] || null : null,
      isInternal: true,
    };
  }

  const primary = pickPrimaryAttendee(attendees, {
    title: context.title,
    internalDomains: config.internalDomains,
  });
  const { domain: workDomain, conflict } = outsideWorkDomain(guests, config, context.title);
  if (conflict) return { companyId: null, isInternal: false };
  const workDomains = new Set(external.map(domainOf).filter(domain => !PERSONAL_DOMAINS.has(domain)));
  const titleLeadDomain = primary?.matchedBy === "meeting_title" ? domainOf(primary.email) : null;
  const companyDomain = titleLeadDomain && workDomains.has(titleLeadDomain) && !workDomain
    ? titleLeadDomain : workDomain;
  if (companyDomain) {
    if (titleLeadDomain && workDomains.has(titleLeadDomain) && titleLeadDomain !== companyDomain)
      return { companyId: null, isInternal: false };
    const selectedEmails = external.filter(email => domainOf(email) === companyDomain);
    if (selectedEmails.some(email => config.ambiguousEmails?.has(email)))
      return { companyId: null, isInternal: false };
    const exact = new Set(selectedEmails.map(email => config.contactEmailToCompany.get(email)).filter(Boolean));
    const knownDomain = config.companyByDomain.get(companyDomain);
    if (exact.size > 1 || (exact.size && knownDomain && !exact.has(knownDomain)))
      return { companyId: null, isInternal: false };
    const companyId = [...exact][0] || knownDomain || null;
    // On a single-work-domain invitation do not ignore another known contact
    // simply because they use a personal inbox. That combination needs review.
    if (workDomains.size === 1 && external.some(email => PERSONAL_DOMAINS.has(domainOf(email)) &&
      (config.ambiguousEmails?.has(email) || (config.contactEmailToCompany.has(email) &&
        config.contactEmailToCompany.get(email) !== companyId))))
      return { companyId: null, isInternal: false };
    return { companyId, isInternal: false };
  }
  if (
    primary?.matchedBy === "meeting_title" &&
    !config.internalDomains.has(domainOf(primary.email))
  ) {
    if (config.ambiguousEmails?.has(primary.email)) return { companyId: null, isInternal: false };
    const exactCompany = config.contactEmailToCompany.get(primary.email);
    if (exactCompany) {
      return {
        companyId: exactCompany,
        isInternal: exactCompany === config.internalCompanyId,
      };
    }
    const domainCompany = config.companyByDomain.get(domainOf(primary.email));
    if (domainCompany) {
      return {
        companyId: domainCompany,
        isInternal: domainCompany === config.internalCompanyId,
      };
    }
    return { companyId: null, isInternal: false };
  }

  const externalDomains = new Set(external.map((email) => domainOf(email)));
  if (external.some((email) => config.ambiguousEmails?.has(email))) return { companyId: null, isInternal: false };
  const hits = new Set<string>();
  for (const email of external) {
    const companyId = config.contactEmailToCompany.get(email);
    if (companyId) hits.add(companyId);
  }
  if (hits.size === 1 && externalDomains.size === 1) {
    return { companyId: Array.from(hits)[0], isInternal: false };
  }
  return { companyId: null, isInternal: false };
}

export function deriveNewClientFromAttendees(
  attendees: Attendee[],
  config: AttendeeConfig,
  context: AttendeeEventContext = {}
): { domain: string; name: string; website: string; email: string } | null {
  if (calendarNonClientKind({ title: context.title, attendees }, config)) return null;
  const guests = calendarGuests(attendees, config);
  const namedLead = pickPrimaryAttendee(guests, { title: context.title, internalDomains: config.internalDomains });
  const namedDomain = namedLead?.matchedBy === "meeting_title" ? domainOf(namedLead.email) : "";
  const { domain: workDomain, conflict } = outsideWorkDomain(guests, config, context.title);
  if (conflict) return null;
  if (namedDomain && workDomain && namedDomain !== workDomain) return null;
  const domain = workDomain || namedDomain;
  if (!domain || PERSONAL_DOMAINS.has(domain) || config.internalDomains.has(domain) || config.ambiguousDomains?.has(domain)) return null;
  const work = guests.filter(attendee => domainOf(attendee.email) === domain);
  if (!work.length || work.some(a => config.ambiguousEmails?.has(a.email))) return null;
  const exactIds = new Set(work.map(a => config.contactEmailToCompany.get(a.email)).filter(Boolean));
  const existing = config.companyByDomain.get(domain);
  if (exactIds.size > 1 || (exactIds.size && existing && !exactIds.has(existing))) return null;
  if (guests.some(a => PERSONAL_DOMAINS.has(domainOf(a.email)) &&
    (config.ambiguousEmails?.has(a.email) || (config.contactEmailToCompany.has(a.email) &&
      config.contactEmailToCompany.get(a.email) !== (existing || [...exactIds][0]))))) return null;
  return {
    domain,
    name: humanizeDomain(domain),
    website: `https://${domain}`,
    email: namedLead?.matchedBy === "meeting_title" ? namedLead.email : work[0].email,
  };
}
