import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../app/context.js";
import * as S from "../schemas.js";

import { listSessions, reportPlayback } from "../../services/playback.js";

export function registerPlaybackRoutes(instance: FastifyInstance, ctx: AppContext): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.put("/v1/playback/:asset_id", { schema: { tags: ["playback"], summary: "Report this device's position for a recording; a seq not above the stored one is ignored unless the report was observed later", params: Type.Object({ asset_id: Type.String() }), body: S.PlaybackBody, response: { 200: S.PlaybackResponse } } }, async (request) => {
    const { accepted, state } = reportPlayback(ctx, request.device.id, request.params.asset_id, request.body);
    return { accepted, position_ms: state.position_ms, speed: state.speed, playing: state.playing === 1, finished: state.finished === 1, seq: state.seq, updated_at: state.updated_at };
  });
  app.get("/v1/playback/sessions", { schema: { tags: ["playback"], summary: "Listening sessions of the last `days` (14 by default), newest first: episode, device, when each started and ended, and from where to where", querystring: Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })) }), response: { 200: S.SessionsSchema } } }, async (request) => ({
    sessions: listSessions(ctx, ctx.now() - (request.query.days ?? 14) * 86_400_000),
  }));
}
