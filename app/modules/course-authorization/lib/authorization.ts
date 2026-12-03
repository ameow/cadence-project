import { data } from "react-router";
import { eq, and } from "drizzle-orm";
import type { db as applicationDb } from "~/db";
import { UserRole, users, courses, enrollments, purchases } from "~/db/schema";
import { getCurrentUserId } from "~/lib/session";
import { resolveCountry } from "~/lib/country.server";
import { checkPppAccess } from "~/lib/ppp";

export type Db = typeof applicationDb;

function getUserById(db: Db, id: number) {
  return db.select().from(users).where(eq(users.id, id)).get();
}

function getCourseById(db: Db, id: number) {
  return db.select().from(courses).where(eq(courses.id, id)).get();
}

function findEnrollment(db: Db, userId: number, courseId: number) {
  return db
    .select()
    .from(enrollments)
    .where(
      and(eq(enrollments.userId, userId), eq(enrollments.courseId, courseId))
    )
    .get();
}

function isUserEnrolled(db: Db, userId: number, courseId: number) {
  return !!findEnrollment(db, userId, courseId);
}

function findPurchase(db: Db, userId: number, courseId: number) {
  return db
    .select()
    .from(purchases)
    .where(and(eq(purchases.userId, userId), eq(purchases.courseId, courseId)))
    .get();
}

// getAccess never throws — the lesson page needs to render a paywall preview for
// signed-out and unenrolled visitors rather than erroring. The require* wrappers
// are built on it for the routes that should just reject.

export type Access = {
  userId: number | null;
  user: ReturnType<typeof getUserById>;
  isAdmin: boolean;
  /** Ownership, independent of the person’s current role. */
  isOwningInstructor: boolean;
  /** Current owning Instructor or Platform Admin: discussion staff permission. */
  isStaff: boolean;
  enrolled: boolean;
  pppBlocked: boolean;
  pppBlockedCountry: string | null;
  pppPurchaseCountry: string | null;
  /**
   * May they read the course's content (lesson bodies, comments)?
   * Owners and Platform Admins always can. Students need an enrollment that isn't PPP-blocked.
   */
  canViewContent: boolean;
};

const SIGNED_OUT: Access = {
  userId: null,
  user: undefined,
  isAdmin: false,
  isOwningInstructor: false,
  isStaff: false,
  enrolled: false,
  pppBlocked: false,
  pppBlockedCountry: null,
  pppPurchaseCountry: null,
  canViewContent: false,
};

export async function getAccess(
  db: Db,
  request: Request,
  courseId: number
): Promise<Access> {
  const userId = await getCurrentUserId(request);
  if (!userId) return SIGNED_OUT;

  const user = getUserById(db, userId);
  if (!user) return SIGNED_OUT;

  const course = getCourseById(db, courseId);
  const isAdmin = user.role === UserRole.Admin;
  const isOwningInstructor = course?.instructorId === userId;
  const isStaff =
    isAdmin || (isOwningInstructor && user.role === UserRole.Instructor);
  const canReadAsOwner = isAdmin || isOwningInstructor;
  const enrolled = isUserEnrolled(db, userId, courseId);

  // Ownership keeps the reading exemption even after an Instructor role change.
  let ppp = {
    blocked: false,
    blockedCountry: null as string | null,
    purchaseCountry: null as string | null,
  };

  if (enrolled && !canReadAsOwner && course) {
    const purchase = findPurchase(db, userId, courseId);
    const currentCountry = await resolveCountry(request);
    ppp = checkPppAccess(
      course.price,
      course.pppEnabled,
      purchase?.country ?? null,
      currentCountry
    );
  }

  return {
    userId,
    user,
    isAdmin,
    isOwningInstructor,
    isStaff,
    enrolled,
    pppBlocked: ppp.blocked,
    pppBlockedCountry: ppp.blockedCountry,
    pppPurchaseCountry: ppp.purchaseCountry,
    canViewContent: canReadAsOwner || (enrolled && !ppp.blocked),
  };
}

/**
 * Throws 401 unless someone is signed in. Returns their user id.
 */
export async function requireUserId(request: Request): Promise<number> {
  const userId = await getCurrentUserId(request);
  if (!userId) {
    throw data("Select a user from the DevUI panel.", { status: 401 });
  }
  return userId;
}

/**
 * Throws 401 when signed out, 403 when the user can't see the course's content.
 * Use in actions — loader guards don't protect actions.
 */
export async function requireContentAccess(
  db: Db,
  request: Request,
  courseId: number
): Promise<Access> {
  const access = await getAccess(db, request, courseId);

  if (!access.userId) {
    throw data("Select a user from the DevUI panel.", { status: 401 });
  }

  if (!access.canViewContent) {
    throw data("You must be enrolled in this course.", { status: 403 });
  }

  return access;
}

/**
 * Throws unless the user is the course's own instructor, or an admin.
 */
export async function requireStaff(
  db: Db,
  request: Request,
  courseId: number
): Promise<Access> {
  const access = await getAccess(db, request, courseId);

  if (!access.userId) {
    throw data("Select a user from the DevUI panel.", { status: 401 });
  }

  if (!access.isStaff) {
    throw data("Only this course's instructor can do that.", { status: 403 });
  }

  return access;
}

/**
 * Throws unless the user is an instructor or an admin, without tying them to a
 * particular course — for pages that span all of someone's courses.
 */
export async function requireInstructorOrAdmin(
  db: Db,
  request: Request,
  errors: ManagementErrors = {
    unauthenticated: "Select a user from the DevUI panel.",
    forbidden: "Only instructors can access this page.",
  }
) {
  const userId = await getCurrentUserId(request);
  if (!userId) throw data(errors.unauthenticated, { status: 401 });
  const user = getUserById(db, userId);

  if (
    !user ||
    (user.role !== UserRole.Instructor && user.role !== UserRole.Admin)
  ) {
    throw data(errors.forbidden, { status: 403 });
  }

  return { userId, user, isAdmin: user.role === UserRole.Admin };
}

export type ManagementErrors = {
  unauthenticated: string;
  forbidden: string;
};

/** Check identity and role before routes parse parameters or load resources. */
export async function requireManagement(
  db: Db,
  request: Request,
  errors: ManagementErrors
) {
  const { userId, user } = await requireInstructorOrAdmin(db, request, errors);

  return {
    /** Routes may handle missing courses first, or combine absence and denial. */
    requireCourse<T extends { instructorId: number }>(
      course: T | undefined,
      forbidden: string
    ): T {
      if (
        !course ||
        (course.instructorId !== userId && user.role !== UserRole.Admin)
      ) {
        throw data(forbidden, { status: 403 });
      }
      return course;
    },
  };
}
