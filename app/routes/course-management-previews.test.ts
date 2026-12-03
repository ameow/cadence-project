import { beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";

const database = vi.hoisted(() => ({
  current: undefined as ReturnType<typeof createTestDb> | undefined,
}));
vi.mock("~/db", () => ({
  db: new Proxy(
    {},
    {
      get(_target, key) {
        const db = database.current;
        if (!db) throw new Error("Test database not initialized");
        const value = Reflect.get(db, key);
        return typeof value === "function" ? value.bind(db) : value;
      },
    }
  ),
}));
import { loader as roster } from "./instructor.$courseId.students";
import { loader as preview } from "./instructor.$courseId.modules.$moduleId";

let base: ReturnType<typeof seedBaseData>;
let moduleId: number;
beforeEach(() => {
  const db = createTestDb();
  database.current = db;
  base = seedBaseData(db);
  moduleId = db
    .insert(schema.modules)
    .values({
      courseId: base.course.id,
      title: "First module",
      position: 0,
    })
    .returning()
    .get().id;
});

it.each([schema.UserRole.Instructor, schema.UserRole.Admin])(
  "owning Instructor and Platform Admin (%s) load roster and preview without Enrollment",
  async (role) => {
    const db = database.current;
    if (!db) throw new Error("Test database not initialized");
    const id =
      role === schema.UserRole.Instructor ? base.instructor.id : base.user.id;
    db.update(schema.users).set({ role }).where(eq(schema.users.id, id)).run();
    const lesson = db
      .insert(schema.lessons)
      .values({
        moduleId,
        title: "First lesson",
        position: 0,
        durationMinutes: 12,
      })
      .returning()
      .get();
    expect(await roster(await args(id))).toEqual({
      course: base.course,
      students: [],
      quizCount: 0,
    });
    expect(await preview(await args(id))).toEqual({
      course: {
        id: base.course.id,
        title: "Test Course",
        slug: "test-course",
        instructorName: "Test Instructor",
        instructorAvatarUrl: null,
        instructorBio: null,
      },
      module: {
        id: moduleId,
        courseId: base.course.id,
        title: "First module",
        position: 0,
        createdAt: expect.any(String),
        lessons: [lesson],
      },
      totalLessons: 1,
      totalDuration: 12,
    });
  }
);

it("preview keeps strict parameters and checks module presence and course membership after ownership", async () => {
  await expect(
    preview(await args(base.instructor.id, `${base.course.id}suffix`))
  ).rejects.toMatchObject({
    data: "Invalid parameters",
    init: { status: 400 },
  });
  await expect(
    preview(await args(base.instructor.id, String(base.course.id), "invalid"))
  ).rejects.toMatchObject({
    data: "Invalid parameters",
    init: { status: 400 },
  });
  await expect(
    preview(await args(base.instructor.id, String(base.course.id), "999"))
  ).rejects.toMatchObject({ data: "Module not found.", init: { status: 404 } });
  const db = database.current;
  if (!db) throw new Error("Test database not initialized");
  const otherCourse = db
    .insert(schema.courses)
    .values({
      ...base.course,
      id: undefined,
      title: "Other course",
      slug: "other-course",
      instructorId: base.instructor.id,
      categoryId: base.category.id,
    })
    .returning()
    .get();
  const otherModule = db
    .insert(schema.modules)
    .values({
      courseId: otherCourse.id,
      title: "Other module",
      position: 0,
    })
    .returning()
    .get();
  await expect(
    preview(
      await args(
        base.instructor.id,
        String(base.course.id),
        String(otherModule.id)
      )
    )
  ).rejects.toMatchObject({
    data: "Module not found in this course.",
    init: { status: 404 },
  });
});

it("roster preserves its existing parseInt course parameter behavior", async () => {
  expect(
    await roster(await args(base.instructor.id, `${base.course.id}suffix`))
  ).toEqual({ course: base.course, students: [], quizCount: 0 });
});

async function args(
  userId?: number,
  courseId = String(base.course.id),
  modId = String(moduleId)
) {
  const headers = new Headers();
  if (userId)
    headers.set(
      "Cookie",
      await setCurrentUserId(new Request("https://cadence.test"), userId)
    );
  return {
    request: new Request("https://cadence.test", { headers }),
    params: { courseId, moduleId: modId },
    context: {},
  } as Parameters<typeof preview>[0] & Parameters<typeof roster>[0];
}

it.each([
  [
    "roster",
    roster,
    "Select a user from the DevUI panel to view student roster.",
    "Invalid course ID.",
    "You can only view students for your own courses.",
  ],
  [
    "preview",
    preview,
    "Select a user from the DevUI panel to manage courses.",
    "Invalid parameters",
    "You can only view your own courses.",
  ],
] as const)(
  "%s preserves authentication, role, parameters, course, and ownership precedence",
  async (_name, loader, identityError, parameterError, ownershipError) => {
    for (const [id, message, status] of [
      [undefined, identityError, 401],
      [999, "Only instructors and admins can access this page.", 403],
      [base.user.id, "Only instructors and admins can access this page.", 403],
    ] as const) {
      await expect(
        loader(await args(id, "invalid", "invalid"))
      ).rejects.toMatchObject({ data: message, init: { status } });
    }
    const db = database.current;
    if (!db) throw new Error("Test database not initialized");
    db.update(schema.users)
      .set({ role: schema.UserRole.Student })
      .where(eq(schema.users.id, base.instructor.id))
      .run();
    await expect(loader(await args(base.instructor.id))).rejects.toMatchObject({
      data: "Only instructors and admins can access this page.",
      init: { status: 403 },
    });
    db.update(schema.users)
      .set({ role: schema.UserRole.Instructor })
      .where(eq(schema.users.id, base.user.id))
      .run();
    await expect(
      loader(await args(base.user.id, "invalid"))
    ).rejects.toMatchObject({ data: parameterError, init: { status: 400 } });
    await expect(loader(await args(base.user.id, "999"))).rejects.toMatchObject(
      { data: "Course not found.", init: { status: 404 } }
    );
    await expect(
      loader(await args(base.user.id, String(base.course.id), "999"))
    ).rejects.toMatchObject({ data: ownershipError, init: { status: 403 } });
  }
);
