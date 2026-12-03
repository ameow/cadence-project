import { db } from "~/db";
import * as authorization from "./lib/authorization";
import type { Db } from "./lib/authorization";
export type { Access } from "./lib/authorization";

/** The same course policy bound to the application or migrated test database. */
export function createCourseAuthorization(database: Db) {
  return {
    getAccess: (request: Request, courseId: number) =>
      authorization.getAccess(database, request, courseId),
    requireContentAccess: (request: Request, courseId: number) =>
      authorization.requireContentAccess(database, request, courseId),
    requireStaff: (request: Request, courseId: number) =>
      authorization.requireStaff(database, request, courseId),
    requireInstructorOrAdmin: (request: Request) =>
      authorization.requireInstructorOrAdmin(database, request),
    requireManagement: (
      request: Request,
      errors: authorization.ManagementErrors
    ) => authorization.requireManagement(database, request, errors),
    requireUserId: authorization.requireUserId,
  };
}

export const courseAuthorization =
  /* @__PURE__ */ createCourseAuthorization(db);
