import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getAuthedServiceClient,
  jsonError,
  parseJsonWithSchema,
  validationError
} from "@/lib/api-utils";
import { createSupabaseServiceClient, getAuthenticatedUser } from "@/lib/supabase-server";
import { notifyAllRegisteredUsersOfNewPost } from "@/lib/notifications";

const createShiftSchema = z.object({
  professionalType: z.enum(["doctor", "nurse", "technician"]).default("doctor"),
  specialty: z.string().min(1),
  date: z.string().min(1),
  startTime: z.string().min(1),
  endTime: z.string().min(1),
  pay: z.coerce.number().int().positive(),
  area: z.string().min(1),
  notes: z.string().optional(),
  isUrgent: z.boolean().default(false)
});

export async function GET(request: Request) {
  const service = createSupabaseServiceClient();

  if (!service) {
    return jsonError("Supabase service role is not configured.", 500);
  }

  const user = await getAuthenticatedUser();
  const url = new URL(request.url);
  const specialty = url.searchParams.get("specialty");
  const area = url.searchParams.get("area");
  const date = url.searchParams.get("date");
  const professionalType = url.searchParams.get("professionalType");

  const publicParam = url.searchParams.get("public");
  const isPublic = publicParam === "true" || !user;

  let query = service
    .from("shifts")
    .select("*, clinic:clinics(*)")
    .order("date", { ascending: true });

  if (isPublic) {
    query = query.eq("status", "active");
  }

  if (specialty) {
    query = query.eq("specialty", specialty);
  }

  if (area) {
    query = query.eq("area", area);
  }

  if (date) {
    query = query.eq("date", date);
  }

  if (professionalType) {
    if (!["doctor", "nurse", "technician"].includes(professionalType)) {
      return jsonError("Invalid professionalType filter.", 422);
    }
    query = query.eq("professional_type", professionalType);
  }

  const { data, error } = await query;

  if (error) {
    return jsonError(error.message, 500);
  }

  const sanitized = (data ?? []).map((shift: Record<string, unknown>) => {
    if (isPublic && shift.clinic && typeof shift.clinic === "object") {
      const safeClinic = { ...(shift.clinic as Record<string, unknown>) };
      delete safeClinic.phone;
      delete safeClinic.contact_person;
      delete safeClinic.contact_phone;
      delete safeClinic.reg_cert_url;
      return { ...shift, clinic: safeClinic };
    }
    return shift;
  });

  return NextResponse.json({ shifts: sanitized });
}

export async function POST(request: Request) {
  try {
    const auth = await getAuthedServiceClient();

    if ("error" in auth) {
      return auth.error;
    }

    const values = await parseJsonWithSchema(request, createShiftSchema);
    const { data: clinicData, error: clinicError } = await auth.service
      .from("clinics")
      .select("id, name, area")
      .eq("user_id", auth.user.id)
      .maybeSingle();

    if (clinicError) {
      return jsonError("Unable to load clinic profile.", 500);
    }

    if (!clinicData) {
      return jsonError(
        "Clinic onboarding not completed. Complete clinic onboarding before posting shifts.",
        404
      );
    }

    const clinic = clinicData as { id: string; name?: string; area?: string };

    const { data, error } = await auth.service
      .from("shifts")
      .insert({
        clinic_id: clinic.id,
        professional_type: values.professionalType,
        specialty: values.specialty,
        date: values.date,
        start_time: values.startTime,
        end_time: values.endTime,
        pay: values.pay,
        area: values.area,
        notes: values.notes,
        is_urgent: values.isUrgent,
        status: "active"
      })
      .select("id")
      .single();

    if (error || !data) {
      return jsonError(error?.message ?? "Unable to create shift.", 500);
    }

    const row = data as { id: string };

    await notifyAllRegisteredUsersOfNewPost(auth.service, {
      kind: "shift",
      clinicName: clinic.name ?? "Healthcare Facility",
      professionalType: values.professionalType,
      specialty: values.specialty,
      location: values.area || clinic.area || "Hyderabad",
      date: values.date,
      startTime: values.startTime,
      endTime: values.endTime,
      pay: values.pay,
      isUrgent: values.isUrgent,
      notes: values.notes,
    });

    return NextResponse.json({ id: row.id, status: "pending_payment" }, { status: 201 });
  } catch (error) {
    return validationError(error);
  }
}
