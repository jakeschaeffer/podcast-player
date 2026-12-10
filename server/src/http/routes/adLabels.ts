import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../app/context.js";
import { deleteAdLabel, getAdLabelEpisode, listAdLabelEpisodes, listAdLabelShows, saveAdLabel } from "../../services/adLabels.js";
import * as S from "../schemas.js";

const Id = Type.Object({ id: Type.String() });

export function registerAdLabelsRoutes(instance: FastifyInstance, ctx: AppContext): void {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.get("/v1/ad-labels", { schema: { tags: ["episodes"], summary: "Shows whose episodes can be reviewed for ads, with how many are and how the detector scores against them", response: { 200: S.AdLabelShowsSchema } } }, async () => listAdLabelShows(ctx));
  app.get("/v1/ad-labels/feeds/:id", { schema: { tags: ["episodes"], summary: "A show's episodes with a transcript, newest first, each with its review state", params: Id, response: { 200: S.AdLabelEpisodesSchema } } }, async (request) =>
    listAdLabelEpisodes(ctx, request.params.id),
  );
  app.get("/v1/ad-labels/episodes/:id", { schema: { tags: ["episodes"], summary: "One episode to review: audio, the transcript to read, the detector's ad breaks and the owner's", params: Id, response: { 200: S.AdLabelEpisodeSchema, 409: S.ErrorSchema } } }, async (request) =>
    getAdLabelEpisode(ctx, request.params.id, request.device.id),
  );
  app.put("/v1/ad-labels/episodes/:id", { schema: { tags: ["episodes"], summary: "Save the owner's ad breaks for the episode's recording, replacing any saved before (idempotent). Players are given these in place of the detector's from now on; `reviewed` also counts the episode in the detector's score", params: Id, body: S.AdLabelBody, response: { 200: S.AdLabelEpisodeSchema, 409: S.ErrorSchema } } }, async (request) =>
    saveAdLabel(ctx, request.params.id, request.body, request.device.id),
  );
  app.delete("/v1/ad-labels/episodes/:id", { schema: { tags: ["episodes"], summary: "Forget the owner's ad breaks for the episode's recording (idempotent); players go back to the detector's", params: Id, response: { 200: S.AdLabelEpisodeSchema, 409: S.ErrorSchema } } }, async (request) =>
    deleteAdLabel(ctx, request.params.id, request.device.id),
  );
}
