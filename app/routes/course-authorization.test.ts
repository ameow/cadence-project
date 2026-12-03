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
