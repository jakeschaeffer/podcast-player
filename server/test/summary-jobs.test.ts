import type { Static, TSchema } from "@sinclair/typebox";
import { beforeAll, describe, expect, it } from "vitest";
import type { GenerateRequest, GenerateResult, TextModel } from "../src/adapters/textModel.js";
import type { AppContext } from "../src/app/context.js";
import { drain } from "../src/jobs/worker.js";
import { storeTranscript } from "../src/services/transcripts.js";
import { makeTone, PRICING, recordingFixture, transcriptAbout } from "./helpers/fixture.js";

/** A model whose every call fails with the given message. */
class FailingModel implements TextModel {
  readonly name = "failing";
  calls = 0;
  constructor(private readonly message: string) {}
  async generate<S extends TSchema>(_req: GenerateRequest<S>): Promise<GenerateResult<Static<S>>> {
    this.calls++;
    throw new Error(this.message);
  }
}

let mp3: string;
beforeAll(async () => {
  mp3 = await makeTone();
});

const job = (ctx: AppContext, assetId: string) =>
  ctx.db.prepare("SELECT status FROM job WHERE key = ?").get(`summarize_episode:${assetId}`) as { status: string } | undefined;

describe("summarize_episode job", () => {
  it("leaves the job to the queue's retry policy when the model call times out", async () => {
    const model = new FailingModel("codex exec timed out after 180000 ms");
    const { ctx, assetId } = recordingFixture(mp3, { textModel: model });
    storeTranscript(ctx, assetId, transcriptAbout(PRICING), {});
    await drain(ctx, { kinds: ["summarize_episode"] });
    expect(model.calls).toBe(1);
    expect(job(ctx, assetId)?.status).not.toBe("failed");
  });

  it("fails at once when the model refuses us, since a retry would not be answered either", async () => {
    const model = new FailingModel("codex exec exited 1: unauthorized (401)");
    const { ctx, assetId } = recordingFixture(mp3, { textModel: model });
    storeTranscript(ctx, assetId, transcriptAbout(PRICING), {});
    await drain(ctx, { kinds: ["summarize_episode"] });
    expect(model.calls).toBe(1);
    expect(job(ctx, assetId)?.status).toBe("failed");
  });
});
