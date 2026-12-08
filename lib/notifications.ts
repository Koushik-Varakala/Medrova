import type { SupabaseClient } from "@supabase/supabase-js";
import {
  newOpportunityBroadcastEmailHtml,
  sendEmailBatch,
  type NewOpportunityEmailInput,
} from "@/lib/email";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function addValidEmail(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const normalized = raw.trim().toLowerCase();
  if (EMAIL_REGEX.test(normalized)) {
    target.add(normalized);
  }
}

/**
 * Collects unique, valid email addresses for every user registered on Medrova
 * (Supabase Auth accounts plus legacy/unified professional profile records).
 */
export async function getAllRegisteredEmails(
  service: SupabaseClient
): Promise<string[]> {
  const emails = new Set<string>();

  // 1. Fetch all registered auth.users accounts (paginated)
  const PER_PAGE = 1000;
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await service.auth.admin.listUsers({
      page,
      perPage: PER_PAGE,
    });

    if (error || !data?.users) {
      if (error) {
        console.error("[notifications] auth.admin.listUsers failed:", error.message);
      }
      break;
    }

    for (const user of data.users) {
      addValidEmail(emails, user.email);
    }

    if (data.users.length < PER_PAGE) {
      break;
    }
  }

  // 2. Also include profile emails from healthcare_professionals and doctors tables
  const [profsResult, doctorsResult] = await Promise.all([
    service.from("healthcare_professionals").select("email"),
    service.from("doctors").select("email"),
  ]);

  if (profsResult.data) {
    for (const row of profsResult.data as Array<{ email?: string | null }>) {
      addValidEmail(emails, row.email);
    }
  }

  if (doctorsResult.data) {
    for (const row of doctorsResult.data as Array<{ email?: string | null }>) {
      addValidEmail(emails, row.email);
    }
  }

  return Array.from(emails);
}

function buildPostSubject(post: NewOpportunityEmailInput): string {
  const roleLabel =
    post.professionalType === "nurse"
      ? "Nurse"
      : post.professionalType === "technician"
        ? "Technician"
        : "Doctor";

  if (post.kind === "shift") {
    const urgentPrefix = post.isUrgent ? "Urgent: " : "";
    const locationSuffix = post.location ? ` in ${post.location}` : "";
    return `${urgentPrefix}New ${roleLabel} Shift (${post.specialty})${locationSuffix} — Medrova`;
  }

  const jobTypeLabel = post.jobType === "part_time" ? "Part-Time" : "Full-Time";
  const locationSuffix = post.location ? ` in ${post.location}` : "";
  return `New ${jobTypeLabel} ${roleLabel} Job (${post.specialty})${locationSuffix} — Medrova`;
}

/**
 * Broadcasts an email notification to every registered user on Medrova when a
 * shift, permanent job, or approved quick-post goes live. Never throws.
 */
export async function notifyAllRegisteredUsersOfNewPost(
  service: SupabaseClient,
  post: NewOpportunityEmailInput
): Promise<{ totalRecipients: number; sent: number }> {
  try {
    const recipients = await getAllRegisteredEmails(service);
    if (recipients.length === 0) {
      return { totalRecipients: 0, sent: 0 };
    }

    const subject = buildPostSubject(post);
    const html = newOpportunityBroadcastEmailHtml(post);

    const sent = await sendEmailBatch(
      recipients.map((to) => ({
        to,
        subject,
        html,
      }))
    );

    return { totalRecipients: recipients.length, sent };
  } catch (err) {
    console.error("[notifications] Failed to broadcast new post email:", err);
    return { totalRecipients: 0, sent: 0 };
  }
}
