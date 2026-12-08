import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getAuthedServiceClient,
  jsonError,
  parseJsonWithSchema,
  validationError
} from "@/lib/api-utils";
import { sendEmail, shiftLiveEmailHtml } from "@/lib/email";
import { notifyAllRegisteredUsersOfNewPost } from "@/lib/notifications";

/**
 * POST /api/shifts/[id]/activate
 *
 * Called by the client-side checkout as a UX convenience after payment.
 * The Cashfree webhook is the authoritative activator — this route is
 * a secondary/redundant path that handles the case where the webhook
 * hasn't fired yet but the user's browser reports success.
 *
 * Security gates:
 * 1. Authenticated clinic session (JWT verified server-side)
 * 2. Clinic owns the shift (ownership check)
 * 3. Shift must be pending_payment — idempotent if already active
 */
const activateSchema = z.object({
  paymentId: z.string().min(1),   // Cashfree payment ID or order ID
  orderId: z.string().min(1),
});

export async function POST(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getAuthedServiceClient();
    if ("error" in auth) return auth.error;

    const values = await parseJsonWithSchema(request, activateSchema);

    // ── Security Gate 1: Verify clinic session ──────────────
    const { data: clinicData } = await auth.service
      .from("clinics")
      .select("id, name")
      .eq("user_id", auth.user.id)
      .maybeSingle();

    if (!clinicData) {
      return jsonError("Clinic profile not found.", 404);
    }

    const clinic = clinicData as { id: string; name: string };

    // ── Security Gate 2: Clinic owns this shift ─────────────
    const { data: shift, error: shiftFetchError } = await auth.service
      .from("shifts")
      .select("id, clinic_id, status, professional_type, specialty, date, start_time, end_time, pay, area, notes, is_urgent")
      .eq("id", params.id)
      .eq("clinic_id", clinic.id)  // ← ownership guard
      .maybeSingle();

    if (shiftFetchError || !shift) {
      return jsonError("Shift not found.", 404);
    }

    const shiftRow = shift as {
      id: string;
      clinic_id: string;
      status: string;
      professional_type?: string;
      specialty: string;
      date: string;
      start_time: string;
      end_time: string;
      pay: number;
      area?: string;
      notes?: string;
      is_urgent?: boolean;
    };

    // ── Security Gate 3: Idempotency check ──────────────────
    // If the webhook already activated the shift, return success quietly
    if (shiftRow.status === "active") {
      return NextResponse.json({ success: true, shiftId: params.id, source: "already_active" });
    }

    if (shiftRow.status !== "pending_payment") {
      return jsonError(`Shift cannot be activated — current status: ${shiftRow.status}`, 409);
    }

    // ── Activate the shift ──────────────────────────────────
    const { error: updateError } = await auth.service
      .from("shifts")
      .update({
        status: "active",
        razorpay_payment_id: values.paymentId,
      })
      .eq("id", params.id)
      .eq("status", "pending_payment"); // Prevent race condition with webhook

    if (updateError) {
      return jsonError(updateError.message, 500);
    }

    // ── Update payment record ───────────────────────────────
    await auth.service
      .from("clinic_payments")
      .update({
        status: "completed",
      })
      .eq("shift_id", params.id);

    // ── Send "Shift is Live" email (only if webhook hasn't already) ─
    const clinicEmail = auth.user.email;
    if (clinicEmail) {
      await sendEmail({
        to: clinicEmail,
        subject: "Your Medrova shift is live! 🚀",
        html: shiftLiveEmailHtml({
          clinicName: clinic.name,
          specialty: shiftRow.specialty,
          date: new Date(shiftRow.date).toLocaleDateString("en-IN", { weekday: "long", year: "numeric", month: "long", day: "numeric" }),
          time: `${shiftRow.start_time} – ${shiftRow.end_time}`,
          location: shiftRow.area ?? "Not specified",
          pay: shiftRow.pay,
        }),
      });
    }

    await notifyAllRegisteredUsersOfNewPost(auth.service, {
      kind: "shift",
      clinicName: clinic.name,
      professionalType: shiftRow.professional_type ?? "doctor",
      specialty: shiftRow.specialty,
      location: shiftRow.area ?? "Hyderabad",
      date: shiftRow.date,
      startTime: shiftRow.start_time,
      endTime: shiftRow.end_time,
      pay: shiftRow.pay,
      isUrgent: Boolean(shiftRow.is_urgent),
      notes: shiftRow.notes,
    });

    return NextResponse.json({ success: true, shiftId: params.id, source: "client_activate" });
  } catch (error) {
    return validationError(error);
  }
}
