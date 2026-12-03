import { beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { setCurrentUserId, setDevCountry } from "~/lib/session";
import { createCourseAuthorization } from "../index.server";

let db: ReturnType<typeof createTestDb>;
let base: ReturnType<typeof seedBaseData>;
let auth: ReturnType<typeof createCourseAuthorization>;
beforeEach(() => {
  db = createTestDb();
  base = seedBaseData(db);
  auth = createCourseAuthorization(db);
});
async function request(userId?: number, country?: string, override?: string) {
  let req = new Request("https://cadence.test", {
    headers: country ? { "CF-IPCountry": country } : {},
  });
  if (userId !== undefined)
    req.headers.set("Cookie", await setCurrentUserId(req, userId));
  if (override) req.headers.set("Cookie", await setDevCountry(req, override));
  return req;
}
it("a course owner who is now a Student can read without Enrollment but cannot act as discussion staff", async () => {
  db.update(schema.users)
    .set({ role: schema.UserRole.Student })
    .where(eq(schema.users.id, base.instructor.id))
    .run();
  const req = await request(base.instructor.id, "US");
  expect(await auth.getAccess(req, base.course.id)).toMatchObject({
    userId: base.instructor.id,
    enrolled: false,
    canViewContent: true,
    isStaff: false,
  });
  await expect(auth.requireStaff(req, base.course.id)).rejects.toMatchObject({
    data: "Only this course's instructor can do that.",
    init: { status: 403 },
  });
});

it.each([undefined, 999])(
  "signed-out or deleted identity %s has operation-specific behavior",
  async (id) => {
    const req = await request(id);
    expect(await auth.getAccess(req, base.course.id)).toMatchObject({
      userId: null,
      canViewContent: false,
      isStaff: false,
    });
    for (const guard of [auth.requireContentAccess, auth.requireStaff]) {
      await expect(guard(req, base.course.id)).rejects.toMatchObject({
        data: "Select a user from the DevUI panel.",
        init: { status: 401 },
      });
    }
    await expect(auth.requireInstructorOrAdmin(req)).rejects.toMatchObject({
      data: id
        ? "Only instructors can access this page."
        : "Select a user from the DevUI panel.",
      init: { status: id ? 403 : 401 },
    });
    if (id) expect(await auth.requireUserId(req)).toBe(id);
    else
      await expect(auth.requireUserId(req)).rejects.toMatchObject({
        init: { status: 401 },
      });
  }
);

it.each([
  ["owner", true, true],
  ["other Instructor", false, false],
  ["Platform Admin", true, true],
  ["Student", false, false],
] as const)(
  "%s has the expected content and discussion permissions",
  async (kind, read, staff) => {
    let id = base.instructor.id;
    if (kind === "Student") id = base.user.id;
    if (kind === "other Instructor" || kind === "Platform Admin") {
      id = db
        .insert(schema.users)
        .values({
          name: kind,
          email: `${kind}@example.test`,
          role:
            kind === "Platform Admin"
              ? schema.UserRole.Admin
              : schema.UserRole.Instructor,
        })
        .returning()
        .get().id;
    }
    const req = await request(id);
    expect(await auth.getAccess(req, base.course.id)).toMatchObject({
      userId: id,
      canViewContent: read,
      isStaff: staff,
      enrolled: false,
    });
    if (staff)
      expect(await auth.requireStaff(req, base.course.id)).toMatchObject({
        userId: id,
      });
    else
      await expect(
        auth.requireStaff(req, base.course.id)
      ).rejects.toMatchObject({ init: { status: 403 } });
    if (read)
      expect(
        await auth.requireContentAccess(req, base.course.id)
      ).toMatchObject({ userId: id });
    else
      await expect(
        auth.requireContentAccess(req, base.course.id)
      ).rejects.toMatchObject({
        data: "You must be enrolled in this course.",
        init: { status: 403 },
      });
    if (kind === "Student")
      await expect(auth.requireInstructorOrAdmin(req)).rejects.toMatchObject({
        init: { status: 403 },
      });
    else
      expect(await auth.requireInstructorOrAdmin(req)).toMatchObject({
        userId: id,
      });
  }
);

it.each([
  ["discount matching", "IN", "IN", 10000, true, false],
  ["discount different", "IN", "US", 10000, true, true],
  ["full price", "US", "IN", 10000, true, false],
  ["no recorded country", null, "US", 10000, true, false],
  ["no current country", "IN", undefined, 10000, true, false],
  ["no Purchase", undefined, "US", 10000, true, false],
  ["free course", "IN", "US", 0, true, false],
  ["PPP disabled", "IN", "US", 10000, false, false],
] as const)(
  "Enrollment combines PPP: %s",
  async (_label, purchaseCountry, country, price, pppEnabled, blocked) => {
    db.update(schema.courses)
      .set({ price, pppEnabled })
      .where(eq(schema.courses.id, base.course.id))
      .run();
    db.insert(schema.enrollments)
      .values({ userId: base.user.id, courseId: base.course.id })
      .run();
    if (purchaseCountry !== undefined)
      db.insert(schema.purchases)
        .values({
          userId: base.user.id,
          courseId: base.course.id,
          country: purchaseCountry,
          amountPaid: 4000,
        })
        .run();
    expect(
      await auth.getAccess(await request(base.user.id, country), base.course.id)
    ).toMatchObject({
      enrolled: true,
      canViewContent: !blocked,
      pppBlocked: blocked,
      pppPurchaseCountry: blocked ? "IN" : null,
      pppBlockedCountry: blocked ? "US" : null,
    });
  }
);

it("the real dev-country cookie overrides the header in the combined PPP decision", async () => {
  db.update(schema.courses)
    .set({ price: 10000, pppEnabled: true })
    .where(eq(schema.courses.id, base.course.id))
    .run();
  db.insert(schema.enrollments)
    .values({ userId: base.user.id, courseId: base.course.id })
    .run();
  db.insert(schema.purchases)
    .values({
      userId: base.user.id,
      courseId: base.course.id,
      country: "IN",
      amountPaid: 4000,
    })
    .run();
  expect(
    await auth.getAccess(
      await request(base.user.id, "US", "IN"),
      base.course.id
    )
  ).toMatchObject({ canViewContent: true, pppBlocked: false });
});

it.each([
  schema.UserRole.Student,
  schema.UserRole.Instructor,
  schema.UserRole.Admin,
])("owner/Admin PPP exemption survives role %s", async (role) => {
  db.update(schema.users)
    .set({ role })
    .where(eq(schema.users.id, base.instructor.id))
    .run();
  db.update(schema.courses)
    .set({ price: 10000, pppEnabled: true })
    .where(eq(schema.courses.id, base.course.id))
    .run();
  db.insert(schema.enrollments)
    .values({ userId: base.instructor.id, courseId: base.course.id })
    .run();
  db.insert(schema.purchases)
    .values({
      userId: base.instructor.id,
      courseId: base.course.id,
      country: "IN",
      amountPaid: 4000,
    })
    .run();
  expect(
    await auth.getAccess(
      await request(base.instructor.id, "US"),
      base.course.id
    )
  ).toMatchObject({
    canViewContent: true,
    pppBlocked: false,
    isStaff: role !== schema.UserRole.Student,
  });
});

it("missing courses preserve the existing lookup rather than introducing a 404", async () => {
  expect(
    await auth.getAccess(await request(base.instructor.id), 999)
  ).toMatchObject({
    userId: base.instructor.id,
    canViewContent: false,
    isStaff: false,
  });
  db.update(schema.users)
    .set({ role: schema.UserRole.Admin })
    .where(eq(schema.users.id, base.user.id))
    .run();
  expect(
    await auth.requireStaff(await request(base.user.id), 999)
  ).toMatchObject({ canViewContent: true, isStaff: true });
});

it("a Platform Admin has PPP exemption on another Instructor's course", async () => {
  db.update(schema.users)
    .set({ role: schema.UserRole.Admin })
    .where(eq(schema.users.id, base.user.id))
    .run();
  db.update(schema.courses)
    .set({ price: 10000, pppEnabled: true })
    .where(eq(schema.courses.id, base.course.id))
    .run();
  db.insert(schema.enrollments)
    .values({ userId: base.user.id, courseId: base.course.id })
    .run();
  db.insert(schema.purchases)
    .values({
      userId: base.user.id,
      courseId: base.course.id,
      country: "IN",
      amountPaid: 4000,
    })
    .run();
  expect(
    await auth.getAccess(await request(base.user.id, "US"), base.course.id)
  ).toMatchObject({
    canViewContent: true,
    isOwningInstructor: false,
    isStaff: true,
    pppBlocked: false,
  });
});

it.each([false, true])(
  "an owning Instructor can manage with Enrollment %s and a differing PPP country",
  async (enrolled) => {
    db.update(schema.courses)
      .set({ price: 10000, pppEnabled: true })
      .where(eq(schema.courses.id, base.course.id))
      .run();
    db.insert(schema.purchases)
      .values({
        userId: base.instructor.id,
        courseId: base.course.id,
        country: "IN",
        amountPaid: 4000,
      })
      .run();
    if (enrolled)
      db.insert(schema.enrollments)
        .values({ userId: base.instructor.id, courseId: base.course.id })
        .run();
    const manager = await auth.requireManagement(
      await request(base.instructor.id, "US"),
      { unauthenticated: "Sign in to edit.", forbidden: "Instructors only." }
    );
    expect(manager.requireCourse(base.course, "Not your course.")).toEqual(
      base.course
    );
  }
);

it.each([
  ["owning Instructor", schema.UserRole.Instructor, true, true],
  ["other Instructor", schema.UserRole.Instructor, false, false],
  ["Platform Admin", schema.UserRole.Admin, false, true],
  ["Student", schema.UserRole.Student, false, false],
  ["former Instructor", schema.UserRole.Student, true, false],
] as const)("management policy for %s", async (_kind, role, owns, allowed) => {
  const id = owns ? base.instructor.id : base.user.id;
  db.update(schema.users).set({ role }).where(eq(schema.users.id, id)).run();
  const operation = auth.requireManagement(await request(id, "US"), {
    unauthenticated: "Custom identity denial",
    forbidden: "Custom role denial",
  });
  if (role === schema.UserRole.Student) {
    await expect(operation).rejects.toMatchObject({
      data: "Custom role denial",
      init: { status: 403 },
    });
    return;
  }
  const manager = await operation;
  if (allowed)
    expect(
      manager.requireCourse(base.course, "Custom ownership denial")
    ).toEqual(base.course);
  else
    expect(() =>
      manager.requireCourse(base.course, "Custom ownership denial")
    ).toThrowError(
      expect.objectContaining({
        data: "Custom ownership denial",
        init: { status: 403 },
      })
    );
  expect(() =>
    manager.requireCourse(undefined, "Course not found or not yours.")
  ).toThrowError(
    expect.objectContaining({
      data: "Course not found or not yours.",
      init: { status: 403 },
    })
  );
});

it.each([undefined, 999])(
  "management keeps absent/deleted identity %s errors distinct",
  async (id) => {
    await expect(
      auth.requireManagement(await request(id), {
        unauthenticated: "Custom identity denial",
        forbidden: "Custom role denial",
      })
    ).rejects.toMatchObject({
      data: id === undefined ? "Custom identity denial" : "Custom role denial",
      init: { status: id === undefined ? 401 : 403 },
    });
  }
);
