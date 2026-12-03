import "server-only";

import { normaliseCompanyDomain } from "@/lib/company-identity";
import {
  calendarEmailDomain,
  calendarHasExternalGuest,
  DEFAULT_PROTECTED_INTENT_DOMAINS,
  emailMayInfluenceCompanyIntent,
  markOwnCalendarAttendees,
  pickPrimaryAttendee,
  type CalendarAttendee,
  type PrimaryAttendeeMatch,
} from "@/lib/calendar-subject";
import { supabaseAdmin } from "@/lib/supabase";
import { ensureWorkspaceProfileId } from "@/lib/workspace-profile";
import { loadOwnAccountEmails } from "@/lib/own-account-emails";
import { resolveCallLeadContext } from "@/lib/call-lead-context";

export type UpcomingCallSubjectRecord = {
  id: string;
  company_id?: string | null;
  title?: string | null;
  attendees?: CalendarAttendee[] | null;
  prep?: any;
};

const FALLBACK_INTERNAL_DOMAINS = [
  ...DEFAULT_PROTECTED_INTENT_DOMAINS,
];

export async function loadProtectedIntentDomains(): Promise<string[]> {
  const profileId = await ensureWorkspaceProfileId();
  const { data: profile, error } = await supabaseAdmin
    .from("workspace_profile")
    .select("internal_domains")
    .eq("id", profileId)
    .maybeSingle();
  if (error) throw error;
  return [
    ...FALLBACK_INTERNAL_DOMAINS,
    ...(Array.isArray((profile as any)?.internal_domains)
      ? (profile as any).internal_domains
      : []),
  ];
}

export async function resolveCallLead(
  call: UpcomingCallSubjectRecord
) {
  const selfEmails = await loadOwnAccountEmails();
  const attendees = markOwnCalendarAttendees(call.attendees, selfEmails);
  const profileId = await ensureWorkspaceProfileId();
  const companyId = String(call.company_id || "").trim();
  const [{ data: profile, error: profileError }, companyResult, contactsResult] =
    await Promise.all([
      supabaseAdmin
        .from("workspace_profile")
        .select("internal_domains")
        .eq("id", profileId)
        .maybeSingle(),
      companyId
        ? supabaseAdmin
            .from("companies")
            .select("name,domain,website,profile")
            .eq("id", companyId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      companyId
        ? supabaseAdmin
            .from("contacts")
            .select("name,email,alternate_emails:attributes->emails")
            .eq("company_id", companyId)
            .limit(50)
        : Promise.resolve({ data: [], error: null }),
    ]);
  if (profileError) throw profileError;
  if (companyResult.error) throw companyResult.error;
  if (contactsResult.error) throw contactsResult.error;

  const contacts = (contactsResult.data || []).flatMap(contact => [
    { name: contact.name, email: contact.email },
    ...(Array.isArray(contact.alternate_emails) ? contact.alternate_emails
      .filter((email): email is string => typeof email === "string")
      .map(email => ({ name: contact.name, email })) : []),
  ]);
  const internalDomains = [
    ...FALLBACK_INTERNAL_DOMAINS,
    ...(Array.isArray((profile as any)?.internal_domains)
      ? (profile as any).internal_domains
      : []),
  ];
  const companyDomain = normaliseCompanyDomain(
    (companyResult.data as any)?.domain || (companyResult.data as any)?.website
  );
  const companyInternal =
    (companyResult.data as any)?.profile?.internal === true;
  const hasExternalGuest = calendarHasExternalGuest(
    attendees,
    internalDomains
  );
  // When any outside guest is present, protected internal attendees are only
  // supporting participants and cannot become the lead. With an entirely
  // internal guest list, the named internal person remains selectable. The real
  // external lead can still win by name, contact or company domain regardless
  // of calendar ordering or RSVP status.
  const eligibleAttendees = attendees.filter(
        (attendee) =>
          attendee?.self === true ||
          !attendee?.email ||
          (!(
            hasExternalGuest &&
            internalDomains.some(
              (domain) =>
                String(domain || "").toLowerCase().trim() ===
                calendarEmailDomain(attendee.email as string)
            )
          ) &&
            (!companyResult.data || emailMayInfluenceCompanyIntent(attendee.email, {
              companyDomain,
              companyInternal: companyInternal && !hasExternalGuest,
              protectedDomains: internalDomains,
            })))
      );
  const contactEmails = new Set(contacts.map(contact => String(contact.email || "").toLowerCase().trim()).filter(Boolean));
  // The company is already verified. Don't promote a differently named
  // guest or referrer just because several people from that client joined.
  const companyAttendees = eligibleAttendees.filter(attendee =>
    !attendee.self && attendee.responseStatus !== "declined" && attendee.email &&
      (contactEmails.has(attendee.email.toLowerCase().trim()) ||
       (companyDomain && calendarEmailDomain(attendee.email) === companyDomain))
  );
  const primary = pickPrimaryAttendee(companyId && !companyInternal && companyAttendees.length ? companyAttendees : eligibleAttendees, {
    title: call.title,
    companyDomain,
    contactEmails: [...contactEmails],
    internalDomains,
    selfEmails,
  });
  const savedContact = primary && contacts.find(
    (contact: any) =>
      String(contact.email || "").toLowerCase().trim() === primary.email
  );
  return resolveCallLeadContext(call, eligibleAttendees,
    primary && savedContact?.name ? { ...primary, name: String(savedContact.name).trim() } : primary,
    contacts);
}

export async function resolvePrimaryAttendeeForCall(
  call: UpcomingCallSubjectRecord
): Promise<PrimaryAttendeeMatch | null> {
  return (await resolveCallLead(call)).primaryAttendee;
}

export async function loadPrimaryAttendeeForUpcoming(upcomingId: string) {
  const { data: call, error } = await supabaseAdmin
    .from("upcoming_calls")
    .select("id,company_id,title,attendees,prep")
    .eq("id", upcomingId)
    .maybeSingle();
  if (error) throw error;
  if (!call) return { call: null, primaryAttendee: null };
  return {
    call,
    primaryAttendee: await resolvePrimaryAttendeeForCall(call),
  };
}
