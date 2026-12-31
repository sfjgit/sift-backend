// File: clientGovt.validators.ts
// Path: src/validators/clientGovt.validators.ts
//
// The client bodies with the government add-on's Department Category (31 Dec 2026).

import { z } from "zod";
import { createClientBody } from "@/validators/client.validators";

/** CASPA tbl_b2g_data.dep_category: the three values it uses */
export const DEPARTMENT_CATEGORIES = ["Skilling", "SPSU", "CPSU"] as const;

const govt = createClientBody.shape.govt.unwrap().extend({ departmentCategory: z.enum(DEPARTMENT_CATEGORIES).nullable().optional() }).optional();
export const createClientFullBody = createClientBody.extend({ govt });
export const updateClientFullBody = createClientFullBody.partial();
