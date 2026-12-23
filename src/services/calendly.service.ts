// File: calendly.service.ts
// Path: src/services/calendly.service.ts
//
// Calendly bookings per SPOC, CASPA's wxc_meetMap (view_spoc_csr_dashboard.php L8501): matched by the
// last 10 digits of the SPOC's mobile → active / cancelled counts, the latest meeting and its event.

import prisma from "@/utils/prisma/client";

export const last10 = (phone: string | null | undefined) => {
  const d = (phone ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};

export interface MeetSummary {
  active: number;
  cancelled: number;
  last: Date | null;
  event: string | null;
}

/** per SPOC id: its bookings' summary (only SPOCs that have one) */
export const calendlyFor = async (spocs: { id: string; phone: string | null }[]) => {
  const out = new Map<string, MeetSummary>();
  const byPhone = new Map<string, string[]>();
  for (const s of spocs) {
    const m = last10(s.phone);
    if (m) byPhone.set(m, [...(byPhone.get(m) ?? []), s.id]);
  }
  if (!byPhone.size) return out;
  const rows = await prisma.calendlyBooking.findMany({
    where: { phoneLast10: { in: [...byPhone.keys()] } },
    select: { phoneLast10: true, eventName: true, eventStatus: true, startTime: true },
    orderBy: { startTime: "desc" },
  });
  const per = new Map<string, MeetSummary>();
  for (const r of rows) {
    const o = per.get(r.phoneLast10) ?? { active: 0, cancelled: 0, last: r.startTime, event: r.eventName };
    if (r.eventStatus === "canceled") o.cancelled++;
    else o.active++;
    per.set(r.phoneLast10, o);
  }
  for (const [m, ids] of byPhone) {
    const o = per.get(m);
    if (o) for (const id of ids) out.set(id, o);
  }
  return out;
};

/** every booking for one SPOC's mobile, newest first (the activity pop-up) */
export const calendlyList = (phone: string | null | undefined) => {
  const m = last10(phone);
  if (!m) return Promise.resolve([]);
  return prisma.calendlyBooking.findMany({
    where: { phoneLast10: m },
    select: {
      id: true, inviteeName: true, eventName: true, eventStatus: true, startTime: true,
      endTime: true, bookedAt: true, joinUrl: true, cancelReason: true, notes: true,
    },
    orderBy: { startTime: "desc" },
  });
};
