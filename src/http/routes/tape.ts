import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isMainnet } from "../../config/config.js";
import type { AppContext } from "../context.js";
import { marketId } from "../schemas.js";
import { serializeFill } from "../serialize.js";

const MAX_FILLS = 500;
const DEFAULT_FILLS = 100;

export const registerTapeRoute = (app: FastifyInstance, ctx: AppContext): void => {
  const querySchema = z.object({
    market: marketId(ctx.config),
    limit: z.coerce.number().int().positive().max(MAX_FILLS).default(DEFAULT_FILLS),
  });
  app.get("/v1/tape", async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid query", issues: parsed.error.issues });
    }
    const { market, limit } = parsed.data;
    return {
      network: ctx.config.NETWORK,
      simulated: !isMainnet(ctx.config),
      fills: ctx.tape.recent(market, limit).map(serializeFill),
    };
  });
};
