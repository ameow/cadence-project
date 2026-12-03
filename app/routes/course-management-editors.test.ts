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
import {
  loader as lessonLoader,
  action as lessonAction,
} from "./instructor.$courseId.lessons.$lessonId";
import {
  loader as quizLoader,
  action as quizAction,
} from "./instructor.$courseId.lessons.$lessonId.quiz";

let base: ReturnType<typeof seedBaseData>;
let lessonId: number;
let unrelatedLessonId: number;
beforeEach(() => {
  const db = createTestDb();
  database.current = db;
  base = seedBaseData(db);
  for (const [slug, courseId] of [
    ["owned", base.course.id],
    ["other", undefined],
  ] as const) {
    const id =
      courseId ??
      db
        .insert(schema.courses)
        .values({
          title: "Other course",
          description: "Other",
          salesCopy: markdown("Other"),
          slug,
          instructorId: base.instructor.id,
          categoryId: base.category.id,
          status: schema.CourseStatus.Published,
        })
        .returning()
        .get().id;
    const mod = db
      .insert(schema.modules)
      .values({
        courseId: id,
        title: "Module",
        position: 0,
      })
      .returning()
      .get();
    const lesson = db
      .insert(schema.lessons)
      .values({
        moduleId: mod.id,
        title: "Lesson",
        position: 0,
        content: markdown("Original lesson"),
      })
      .returning()
      .get();
    if (slug === "owned") lessonId = lesson.id;
    else unrelatedLessonId = lesson.id;
  }
});
async function request(userId?: number, fields: Record<string, string> = {}) {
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
function args(
  request: Request,
  courseId = String(base.course.id),
  id = String(lessonId)
) {
  return {
    request,
    params: { courseId, lessonId: id },
    context: {},
  } as Parameters<typeof lessonAction>[0] &
    Parameters<typeof quizAction>[0] &
    Parameters<typeof lessonLoader>[0] &
    Parameters<typeof quizLoader>[0];
}
function setRole(id: number, role: schema.UserRole) {
  const db = database.current;
  if (!db) throw new Error("Test database not initialized");
  db.update(schema.users).set({ role }).where(eq(schema.users.id, id)).run();
}
const quizFields = {
  intent: "save-quiz",
  wizardData: JSON.stringify({
    title: "Revised quiz",
    passingScore: 80,
    questions: [
      {
        id: "q",
        text: "Choose",
        type: schema.QuestionType.MultipleChoice,
        options: [
          { id: "a", text: "Yes", isCorrect: true },
          { id: "b", text: "No", isCorrect: false },
        ],
      },
    ],
  }),
};

it.each([schema.UserRole.Instructor, schema.UserRole.Admin])(
  "permitted %s edits Lessons and creates, replaces, and deletes quizzes without Enrollment",
  async (role) => {
    const id =
      role === schema.UserRole.Instructor ? base.instructor.id : base.user.id;
    setRole(id, role);
    expect(await lessonLoader(args(await request(id)))).toMatchObject({
      lesson: { content: "Original lesson" },
    });
    expect(
      await lessonAction(
        args(
          await request(id, {
            intent: "update-lesson",
            content: "Revised lesson",
            durationMinutes: "12",
            videoUrl: "https://video.test",
            githubRepoUrl: "https://github.test",
          })
        )
      )
    ).toEqual({ success: true });
    expect(await lessonLoader(args(await request(id)))).toMatchObject({
      lesson: {
        content: "Revised lesson",
        durationMinutes: 12,
        videoUrl: "https://video.test",
        githubRepoUrl: "https://github.test",
      },
    });
    expect(await quizLoader(args(await request(id)))).toMatchObject({
      existingQuiz: null,
    });
    expect(await quizAction(args(await request(id, quizFields)))).toEqual({
      success: true,
    });
    expect(await quizLoader(args(await request(id)))).toMatchObject({
      existingQuiz: {
        title: "Revised quiz",
        passingScore: 0.8,
        questions: [
          {
            questionText: "Choose",
            options: [
              { optionText: "Yes", isCorrect: true },
              { optionText: "No", isCorrect: false },
            ],
          },
        ],
      },
    });
    expect(await quizAction(args(await request(id, quizFields)))).toEqual({
      success: true,
    });
    expect(
      await quizAction(args(await request(id, { intent: "delete-quiz" })))
    ).toEqual({ success: true, deleted: true });
    expect(await quizLoader(args(await request(id)))).toMatchObject({
      existingQuiz: null,
    });
  }
);

const operations = [
  {
    name: "Lesson loader",
    run: lessonLoader,
    action: false,
    unauthenticated: "Select a user from the DevUI panel to manage lessons.",
    forbidden: "Only instructors and admins can access this page.",
    ownership: "You can only edit your own courses.",
  },
  {
    name: "Lesson action",
    run: lessonAction,
    action: true,
    unauthenticated: "You must be logged in.",
    forbidden: "Only instructors and admins can edit lessons.",
    ownership: "You can only edit your own courses.",
  },
  {
    name: "quiz loader",
    run: quizLoader,
    action: false,
    unauthenticated: "Select a user from the DevUI panel.",
    forbidden: "Only instructors and admins can access this page.",
    ownership: "You can only edit your own courses.",
  },
  {
    name: "quiz action",
    run: quizAction,
    action: true,
    unauthenticated: "You must be logged in.",
    forbidden: "Only instructors and admins can manage quizzes.",
    ownership: "Course not found or not yours.",
  },
] as const;

it.each(operations)(
  "$name checks identity and role before malformed parameters",
  async (op) => {
    for (const [id, message, status] of [
      [undefined, op.unauthenticated, 401],
      [999, op.forbidden, 403],
      [base.user.id, op.forbidden, 403],
    ] as const) {
      await expect(
        op.run(args(await request(id), "invalid", "invalid"))
      ).rejects.toMatchObject({ data: message, init: { status } });
    }
    setRole(base.instructor.id, schema.UserRole.Student);
    await expect(
      op.run(args(await request(base.instructor.id), "invalid", "invalid"))
    ).rejects.toMatchObject({ data: op.forbidden, init: { status: 403 } });
  }
);

it.each(operations)(
  "$name retains parameter, course, ownership and Lesson error precedence",
  async (op) => {
    const id = base.instructor.id;
    await expect(
      op.run(args(await request(id), "invalid"))
    ).rejects.toMatchObject({
      data: op.action ? "Invalid parameters" : "Invalid course ID.",
      init: { status: 400 },
    });
    await expect(op.run(args(await request(id), "999"))).rejects.toMatchObject({
      data:
        op.name === "quiz action"
          ? "Course not found or not yours."
          : "Course not found.",
      init: { status: op.name === "quiz action" ? 403 : 404 },
    });
    await expect(
      op.run(args(await request(id), String(base.course.id), "invalid"))
    ).rejects.toMatchObject({
      data: op.action ? "Invalid parameters" : "Invalid lesson ID.",
      init: { status: 400 },
    });
    await expect(
      op.run(args(await request(id), String(base.course.id), "999"))
    ).rejects.toMatchObject({
      data: "Lesson not found.",
      init: { status: 404 },
    });
    await expect(
      op.run(
        args(
          await request(id),
          String(base.course.id),
          String(unrelatedLessonId)
        )
      )
    ).rejects.toMatchObject({
      data: "Lesson not found in this course.",
      init: { status: 404 },
    });
    setRole(base.user.id, schema.UserRole.Instructor);
    await expect(
      op.run(
        args(
          await request(base.user.id),
          String(base.course.id),
          op.action ? String(unrelatedLessonId) : "invalid"
        )
      )
    ).rejects.toMatchObject({ data: op.ownership, init: { status: 403 } });
  }
);

it.each(["former Instructor", "Student", "other Instructor"])(
  "denied %s cannot load or mutate Lesson and quiz content",
  async (kind) => {
    await quizAction(args(await request(base.instructor.id, quizFields)));
    const id = kind === "former Instructor" ? base.instructor.id : base.user.id;
    if (kind === "former Instructor") setRole(id, schema.UserRole.Student);
    if (kind === "other Instructor") setRole(id, schema.UserRole.Instructor);
    for (const op of operations) {
      const fields =
        op.name === "Lesson action"
          ? { intent: "update-lesson", content: "Forbidden" }
          : quizFields;
      await expect(
        op.run(args(await request(id, fields)))
      ).rejects.toMatchObject({
        data: kind === "other Instructor" ? op.ownership : op.forbidden,
        init: { status: 403 },
      });
    }
    await expect(
      quizAction(args(await request(id, { intent: "delete-quiz" })))
    ).rejects.toMatchObject({ init: { status: 403 } });
    setRole(base.user.id, schema.UserRole.Admin);
    expect(await lessonLoader(args(await request(base.user.id)))).toMatchObject(
      { lesson: { content: "Original lesson" } }
    );
    expect(await quizLoader(args(await request(base.user.id)))).toMatchObject({
      existingQuiz: { title: "Revised quiz" },
    });
  }
);

it("permitted actions retain form validation and do not replace content on invalid input", async () => {
  const id = base.instructor.id;
  expect(
    await lessonAction(
      args(
        await request(id, {
          intent: "update-lesson",
          content: "Forbidden",
          durationMinutes: "-1",
        })
      )
    )
  ).toMatchObject({
    data: { error: "Duration must be a positive number." },
    init: { status: 400 },
  });
  expect(await lessonLoader(args(await request(id)))).toMatchObject({
    lesson: { content: "Original lesson" },
  });
  await quizAction(args(await request(id, quizFields)));
  for (const wizardData of ["invalid-json", "{}"])
    expect(
      await quizAction(
        args(await request(id, { intent: "save-quiz", wizardData }))
      )
    ).toMatchObject({
      data: { error: "Invalid quiz data." },
      init: { status: 400 },
    });
  expect(await quizLoader(args(await request(id)))).toMatchObject({
    existingQuiz: { title: "Revised quiz" },
  });
  for (const op of operations.filter((op) => op.action))
    expect(await op.run(args(await request(id)))).toMatchObject({
      data: { error: expect.any(String) },
      init: { status: 400 },
    });
});
