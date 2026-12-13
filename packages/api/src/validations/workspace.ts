import { z } from "zod";
import {
  validateDisplayName,
  DISPLAY_NAME_MIN_LEN,
  DISPLAY_NAME_MAX_LEN,
} from "./display-name";

const nameSchema = z
  .string()
  .min(DISPLAY_NAME_MIN_LEN)
  .max(DISPLAY_NAME_MAX_LEN)
  .refine((v) => validateDisplayName(v) === null, {
    message: `Name must be ${DISPLAY_NAME_MIN_LEN}-${DISPLAY_NAME_MAX_LEN} characters with at least one letter or number`,
  });

export const createWorkspaceSchema = z.object({
  name: nameSchema,
});

export const updateWorkspaceSchema = z.object({
  name: nameSchema,
});
