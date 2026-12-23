// File: followUpStop.service.ts
// Path: src/services/followUpStop.service.ts
//
// BG14 — CASPA's ai_meeting rule, done inside sift: once a SPOC has booked a meeting, the
// no-reply follow-ups stop. Follow-ups are for people who have not answered, so the same
// goes for anyone who replied, unsubscribed or bounced on this campaign.
//
// "Booked a meeting" since the campaign was made =
//   · a MEETING task on the SPOC (the meeting form / calendar), or
//   · the call outcome MEETING_FIXED, or
//   · a Calendly booking (not cancelled) on the SPOC's mobile or email.
// Used by the audience n8n pulls for FU1–FU5 (svcCampaign.controller.ts).

import prisma from "@/utils/prisma/client";

export type StopReason = "meeting" | "replied";

/** which of these SPOCs must not get this campaign's follow-ups, and why */
export async function followUpStops(campaignId: string, since: Date, spocIds: string[]): Promise<Map<string, StopReason>> {
  const out = new Map<string, StopReason>();
  if (!spocIds.length) return out;
  const rows = await prisma.$queryRaw<{ id: string; why: StopReason }[]>`
    SELECT s.id,
      CASE WHEN EXISTS (
        SELECT 1 FROM "CampaignRecipient" r
        WHERE r."campaignId" = ${campaignId} AND r."spocId" = s.id
          AND (r."repliedAt" IS NOT NULL OR r.status IN ('REPLIED', 'UNSUBSCRIBED', 'BOUNCED'))
      ) THEN 'replied' ELSE 'meeting' END AS why
    FROM "ClientSpoc" s
    WHERE s.id = ANY(${spocIds})
      AND (
        EXISTS (
          SELECT 1 FROM "CampaignRecipient" r
          WHERE r."campaignId" = ${campaignId} AND r."spocId" = s.id
            AND (r."repliedAt" IS NOT NULL OR r.status IN ('REPLIED', 'UNSUBSCRIBED', 'BOUNCED'))
        )
        OR EXISTS (SELECT 1 FROM "WorkTask" t WHERE t."spocId" = s.id AND t.kind = 'MEETING' AND t."createdAt" >= ${since})
        OR (s."callStatus" = 'MEETING_FIXED' AND coalesce(s."callStatusAt", ${since}) >= ${since})
        OR EXISTS (
          SELECT 1 FROM "CalendlyBooking" b
          WHERE b."tenantId" = s."tenantId"
            AND coalesce(b."eventStatus", 'active') <> 'canceled'
            AND coalesce(b."bookedAt", b."createdAt") >= ${since}
            AND (
              (length(regexp_replace(coalesce(s.phone, ''), '[^0-9]', '', 'g')) >= 10
                AND b."phoneLast10" = right(regexp_replace(s.phone, '[^0-9]', '', 'g'), 10))
              OR (s.email IS NOT NULL AND lower(b."inviteeEmail") = lower(s.email))
            )
        )
      )`;
  for (const r of rows) out.set(r.id, r.why);
  return out;
}
