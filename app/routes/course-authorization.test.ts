import { beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";
import { markdown } from "~/lib/text";
import { setCurrentUserId } from "~/lib/session";

// Bind the production route and authorization queries to one real migrated DB.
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
import { action as reply } from "./instructor.questions";
import {
  action as lessonAction,
  loader as lessonLoader,
} from "./courses.$slug.lessons.$lessonId";
let base: ReturnType<typeof seedBaseData>;
let lessonId: number;
let questionId: number;
beforeEach(() => {
  const db = createTestDb();
  database.current = db;
  base = seedBaseData(db);
  db.update(schema.users)
    .set({ role: schema.UserRole.Student })
    .where(eq(schema.users.id, base.instructor.id))
    .run();
  const module = db
    .insert(schema.modules)
    .values({ courseId: base.course.id, title: "Module", position: 0 })
    .returning()
    .get();
  lessonId = db
    .insert(schema.lessons)
    .values({
      moduleId: module.id,
      title: "Lesson",
      position: 0,
      content: markdown("Course content"),
    })
    .returning()
    .get().id;
  questionId = db
    .insert(schema.comments)
    .values({
      lessonId,
      userId: base.user.id,
      body: markdown("Discussion Question"),
    })
    .returning()
    .get().id;
});
async function post(fields: Record<string, string>, userId?: number) {
  const headers = new Headers();
  if (userId)
    headers.set(
      "Cookie",
      await setCurrentUserId(new Request("https://cadence.test"), userId)
    );
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return new Request("https://cadence.test", {
    method: "POST",
    headers,
    body: form,
  });
}
function replyArgs(request: Request) {
  return { request, params: {}, context: {} } as Parameters<typeof reply>[0];
}
function lessonArgs(request: Request) {
  return {
    request,
    params: { slug: base.course.slug, lessonId: String(lessonId) },
    context: {},
  } as Parameters<typeof lessonAction>[0];
}
it("Discussion Reply validation and missing-question errors precede the staff guard", async () => {
  expect(await reply(replyArgs(await post({})))).toEqual({
    ok: false,
    error: "Enter a reply before posting.",
  });
  await expect(
    reply(
      replyArgs(
        await post({ intent: "reply", commentId: "999", body: "Hello" })
      )
    )
  ).rejects.toMatchObject({
    data: "Question not found",
    init: { status: 404 },
  });
  await expect(
    reply(
      replyArgs(
        await post({
          intent: "reply",
          commentId: String(questionId),
          body: "Hello",
        })
      )
    )
  ).rejects.toMatchObject({
    data: "Select a user from the DevUI panel.",
    init: { status: 401 },
  });
});
it("an owner who is now a Student cannot post as the course's voice", async () => {
  await expect(
    reply(
      replyArgs(
        await post(
          { intent: "reply", commentId: String(questionId), body: "Hello" },
          base.instructor.id
        )
      )
    )
  ).rejects.toMatchObject({
    data: "Only this course's instructor can do that.",
    init: { status: 403 },
  });
});
it("the Lesson payload disables moderation for an owner who is now a Student", async () => {
  const request = new Request("https://cadence.test", {
    headers: {
      Cookie: await setCurrentUserId(
        new Request("https://cadence.test"),
        base.instructor.id
      ),
    },
  });
  expect(await lessonLoader(lessonArgs(request))).toMatchObject({
    canModerate: false,
  });
});
it.each(["Discussion Question", "Discussion Reply"])(
  "an owner who is now a Student cannot delete another person's %s",
  async (kind) => {
    if (kind === "Discussion Reply") {
      const db = database.current;
      if (!db) throw new Error("Test database not initialized");
      questionId = db
        .insert(schema.comments)
        .values({
          lessonId,
          userId: base.user.id,
          parentId: questionId,
          body: markdown("Discussion Reply"),
        })
        .returning()
        .get().id;
    }
    const result = await lessonAction(
      lessonArgs(
        await post(
          { intent: "delete-comment", commentId: String(questionId) },
          base.instructor.id
        )
      )
    );
    expect(result).toEqual({
      ok: false,
      error: "You can only delete your own comments",
    });
  }
);

it("an owner who is now a Student retains independent author permission to delete their contribution", async () => {
  const db = database.current;
  if (!db) throw new Error("Test database not initialized");
  db.update(schema.comments)
    .set({ userId: base.instructor.id })
    .where(eq(schema.comments.id, questionId))
    .run();
  expect(
    await lessonAction(
      lessonArgs(
        await post(
          { intent: "delete-comment", commentId: String(questionId) },
          base.instructor.id
        )
      )
    )
  ).toEqual({ ok: true });
});

import {
  loader as courseLoader,
  action as courseAction,
} from "./instructor.$courseId";
function courseArgs(request: Request, courseId = String(base.course.id)) {
  return { request, params: { courseId }, context: {} } as Parameters<
    typeof courseAction
  >[0];
}

it.each([
  [
    "loader",
    courseLoader,
    "Select a user from the DevUI panel to manage courses.",
    "Only instructors and admins can access this page.",
  ],
  [
    "action",
    courseAction,
    "You must be logged in.",
    "Only instructors and admins can edit courses.",
  ],
] as const)(
  "course editor %s preserves identity/role/parameter/course/ownership precedence",
  async (kind, operation, identityError, roleError) => {
    for (const [id, message, status] of [
      [undefined, identityError, 401],
      [999, roleError, 403],
      [base.user.id, roleError, 403],
      [base.instructor.id, roleError, 403],
    ] as const) {
      await expect(
        operation(courseArgs(await post({}, id), "invalid"))
      ).rejects.toMatchObject({ data: message, init: { status } });
    }
    const db = database.current;
    if (!db) throw new Error("Test database not initialized");
    db.update(schema.users)
      .set({ role: schema.UserRole.Instructor })
      .where(eq(schema.users.id, base.user.id))
      .run();
    await expect(
      operation(courseArgs(await post({}, base.user.id), "invalid"))
    ).rejects.toMatchObject({
      data: kind === "loader" ? "Invalid course ID." : "Invalid parameters",
      init: { status: 400 },
    });
    await expect(
      operation(courseArgs(await post({}, base.user.id), "999"))
    ).rejects.toMatchObject({
      data: "Course not found.",
      init: { status: 404 },
    });
    await expect(
      operation(courseArgs(await post({}, base.user.id)))
    ).rejects.toMatchObject({
      data: "You can only edit your own courses.",
      init: { status: 403 },
    });
  }
);

it.each([schema.UserRole.Instructor, schema.UserRole.Admin])(
  "permitted editor role %s loads and mutates without Enrollment",
  async (role) => {
    const db = database.current;
    if (!db) throw new Error("Test database not initialized");
    const id =
      role === schema.UserRole.Instructor ? base.instructor.id : base.user.id;
    db.update(schema.users).set({ role }).where(eq(schema.users.id, id)).run();
    expect(await courseLoader(courseArgs(await post({}, id)))).toMatchObject({
      course: { title: base.course.title },
      lessonCount: 1,
      enrollmentCount: 0,
    });
    expect(
      await courseAction(
        courseArgs(
          await post({ intent: "update-title", title: "Revised title" }, id)
        )
      )
    ).toEqual({ success: true, field: "title" });
    expect(await courseLoader(courseArgs(await post({}, id)))).toMatchObject({
      course: { title: "Revised title" },
    });
    expect(await courseAction(courseArgs(await post({}, id)))).toMatchObject({
      data: { error: expect.any(String) },
      init: { status: 400 },
    });
  }
);

it.each(["former Instructor", "Student", "other Instructor"])(
  "direct denied %s submissions leave course content unchanged",
  async (kind) => {
    const db = database.current;
    if (!db) throw new Error("Test database not initialized");
    const id = kind === "former Instructor" ? base.instructor.id : base.user.id;
    if (kind === "other Instructor")
      db.update(schema.users)
        .set({ role: schema.UserRole.Instructor })
        .where(eq(schema.users.id, id))
        .run();
    await expect(
      courseAction(
        courseArgs(
          await post({ intent: "update-title", title: "Forbidden title" }, id)
        )
      )
    ).rejects.toMatchObject({
      data:
        kind === "other Instructor"
          ? "You can only edit your own courses."
          : "Only instructors and admins can edit courses.",
      init: { status: 403 },
    });
    db.update(schema.users)
      .set({ role: schema.UserRole.Admin })
      .where(eq(schema.users.id, base.user.id))
      .run();
    expect(
      await courseLoader(courseArgs(await post({}, base.user.id)))
    ).toMatchObject({ course: { title: base.course.title } });
  }
);
