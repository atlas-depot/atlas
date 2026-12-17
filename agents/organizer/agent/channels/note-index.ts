import { defineChannel, GET, POST } from "eve/channels";
import { httpBasic, routeAuth } from "eve/channels/auth";
import { getRun } from "eve/workflow/api";
import { z } from "zod";
import { readBody } from "../../../../server/request-body.ts";
import { indexRunStatusSchema } from "../../../../shared/index-jobs.ts";
import { noteIdSchema } from "../../../../shared/notes.ts";
import { indexRunIdSchema, recoveryRequestSchema } from "../../index-client.ts";
import { createIndexRuntime } from "../../index-runtime.ts";
import { startRecovery } from "../../recovery-runtime.ts";

async function readInput(request: Request): Promise<unknown> {
  const raw = await readBody(request, 256);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

const inputSchema = z.strictObject({ noteId: noteIdSchema });
const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
async function authorize(request: Request) {
  const token = process.env.ORGANIZER_SERVICE_TOKEN;
  if (!token || token.length < 32) return json({ error: "Unavailable" }, 503);
  return routeAuth(request, httpBasic({ username: "api", password: token }));
}

export default defineChannel({
  routes: [
    POST("/internal/recovery", async (request) => {
      try {
        const auth = await authorize(request);
        if (auth instanceof Response) return auth;
        const parsed = recoveryRequestSchema.safeParse(await readInput(request));
        if (!parsed.success) return json({ error: "Invalid request" }, 400);
        await startRecovery(parsed.data.kind);
        return json({ status: "accepted" }, 202);
      } catch {
        return json({ error: "Unavailable" }, 503);
      }
    }),
    POST("/internal/note-index/start", async (request) => {
      try {
        const auth = await authorize(request);
        if (auth instanceof Response) return auth;
        const parsed = inputSchema.safeParse(await readInput(request));
        if (!parsed.success) return json({ error: "Invalid request" }, 400);
        const runtime = createIndexRuntime();
        try {
          return json(await runtime.start(parsed.data.noteId), 202);
        } catch {
          await startRecovery("index").catch(() => {});
          return json({ error: "Unavailable" }, 503);
        } finally {
          await runtime.close();
        }
      } catch {
        return json({ error: "Unavailable" }, 503);
      }
    }),
    GET("/internal/note-index/runs/:runId", async (request, { params }) => {
      try {
        const auth = await authorize(request);
        if (auth instanceof Response) return auth;
        const id = indexRunIdSchema.safeParse(params.runId);
        if (!id.success) return json({ error: "Invalid request" }, 400);
        const status = indexRunStatusSchema.parse(await getRun(id.data).status);
        return json({ runId: id.data, status });
      } catch {
        return json({ error: "Unavailable" }, 503);
      }
    }),
  ],
});
