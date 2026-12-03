import "server-only";

import {
  calendarCompanyAttendees,
  calendarNonClientKind,
  deriveNewClientFromAttendees,
  inferLink,
  type Attendee,
  type AttendeeConfig,
} from "@/lib/attendee-linking";
import { normaliseCompanyDomain } from "@/lib/company-identity";
import { privateRecordFields, type RecordScope } from "@/lib/record-scope";
import { supabaseAdmin } from "@/lib/supabase";

export async function resolveCalendarBookingClient(
  call: { title: string; attendees: Attendee[]; mayCreateClient?: boolean },
  config: AttendeeConfig,
  scope: RecordScope,
): Promise<string | null> {
  if (calendarNonClientKind(call, config)) return null;
  const linked = inferLink(call.attendees, config, call);
  const spec = linked.isInternal ? null : deriveNewClientFromAttendees(call.attendees, config, call);
  let companyId = linked.companyId;
  if (!companyId && spec && call.mayCreateClient !== false) {
    const { data, error } = await supabaseAdmin.from("companies")
      .insert({
        ...privateRecordFields(scope),
        name: spec.name,
        domain: spec.domain,
        website: spec.website,
        profile: { auto_created_from: "calendar" },
      }).select("id,name,domain,owner_id").single();
    if (error && error.message !== "crm_company_domain_conflict") throw error;
    // The workspace duplicate guard serialises inserts. On a competing
    // booking, reuse the winner only if the scoped account can read it.
    const winner = data ?? (error
      ? await (async () => {
          const { data: candidates, error: readError } = await supabaseAdmin
            .from("companies").select("id,name,domain,owner_id")
            .eq("workspace_id", scope.workspaceId).eq("domain", spec.domain).limit(2);
          if (readError) throw readError;
          return candidates?.length === 1 ? candidates[0] : null;
        })()
      : null);
    if (!winner?.id) return null;
    companyId = winner.id;
    config.companyById?.set(winner.id, winner);
    config.companyByDomain.set(spec.domain, winner.id);
  }
  if (!companyId || !spec || call.mayCreateClient === false) return companyId;

  const company = config.companyById?.get(companyId);
  if (company?.owner_id !== scope.userId || normaliseCompanyDomain(company.domain || company.website) !== spec.domain) {
    return companyId;
  }
  const contacts = calendarCompanyAttendees(call.attendees, config, spec.domain)
    .filter(a => !config.contactEmailToCompany.has(a.email))
    .slice(0, 30);
  for (const attendee of contacts) {
    const email = attendee.email;
    const calendarName = String(attendee.displayName || "").trim();
    const name = calendarName && !calendarName.includes("@") ? calendarName.slice(0, 150)
      : email.split("@")[0].split(/[._-]+/).filter(Boolean)
        .map(part => part[0].toUpperCase() + part.slice(1)).join(" ").slice(0, 150);
    const { error } = await supabaseAdmin.from("contacts").insert({
      ...privateRecordFields(scope), company_id: companyId, email, name: name || null,
    });
    // Never reassign an email or expose the conflicting contact. A matching
    // company still stands independently; the next sync refreshes aliases.
    if (error && error.message !== "crm_contact_email_conflict") throw error;
    if (!error) config.contactEmailToCompany.set(email, companyId);
  }
  return companyId;
}
