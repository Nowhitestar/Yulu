import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AudioArchive } from "../audioArchive.js";
import { publicProcedure, router, uiMutationProcedure, type AppContext } from "../trpc.js";

const OlderThanDays = z.number().int().min(1).max(3650);

function archive(ctx: AppContext): AudioArchive {
  if (!ctx.audioArchive) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Audio storage is unavailable" });
  return ctx.audioArchive;
}

/**
 * Recording audio storage (ADR-014): usage, compressing earlier recordings,
 * and the attendee's confirmed audio cleanup. Nothing here runs on its own.
 */
export const storageRouter = router({
  usage: publicProcedure.query(({ ctx }) => archive(ctx).usage()),

  compress: uiMutationProcedure.mutation(({ ctx }) => archive(ctx).compressAll()),

  cancelCompression: uiMutationProcedure.mutation(({ ctx }) => archive(ctx).cancelCompression()),

  removalPlan: publicProcedure
    .input(z.object({ olderThanDays: OlderThanDays }).strict())
    .query(({ ctx, input }) => {
      const { stems: _stems, ...plan } = archive(ctx).removalPlan(input.olderThanDays);
      return plan;
    }),

  removeAudio: uiMutationProcedure
    .input(z.object({ olderThanDays: OlderThanDays, confirmed: z.literal(true) }).strict())
    .mutation(({ ctx, input }) => archive(ctx).removeAudio(input.olderThanDays)),

  deleteDictationAudio: uiMutationProcedure
    .input(z.object({ confirmed: z.literal(true) }).strict())
    .mutation(({ ctx }) => archive(ctx).deleteDictationAudio()),
});
