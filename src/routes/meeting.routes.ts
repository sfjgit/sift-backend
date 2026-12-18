// File: meeting.routes.ts
// Path: src/routes/meeting.routes.ts
//
// Meetings and key accounts across every client — the web's two pages.
// One meeting's own form stays on the client it belongs to (client.routes.ts).

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { listMeetings, meetingListQuery, meetingStats } from "@/controller/meetingList.controller";
import { createMeeting, createMeetingBody, getMeetingOptions } from "@/controller/meeting.controller";
import { keyAccountAnalytics, keyAccountQuery, keyAccountStats, listKeyAccounts } from "@/controller/keyAccount.controller";

export const meetingRouter = Router();
meetingRouter.use(authenticateUser);

const read = authorize("clients.read");
const work = authorize("client_notes.create");

// the counts band — before the list, so "stats" is not read as a filter
meetingRouter.get("/stats", read, validate.query(meetingListQuery), meetingStats);
// the pick lists on their own, for a meeting that does not exist yet
meetingRouter.get("/options", read, getMeetingOptions);
meetingRouter.get("/", read, validate.query(meetingListQuery), listMeetings);
// book it and fill it in with one save — SPOC first, the client follows from them
meetingRouter.post("/", work, validate.body(createMeetingBody), createMeeting);

export const keyAccountRouter = Router();
keyAccountRouter.use(authenticateUser);

keyAccountRouter.get("/stats", read, validate.query(keyAccountQuery), keyAccountStats);
 keyAccountRouter.get("/analytics", read, validate.query(keyAccountQuery), keyAccountAnalytics);
keyAccountRouter.get("/", read, validate.query(keyAccountQuery), listKeyAccounts);
