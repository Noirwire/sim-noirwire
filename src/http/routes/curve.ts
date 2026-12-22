import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isMainnet } from "../../config/config.js";
import { CURVE_MAX_AGE_MS } from "../../markets/price-curve.js";
import type { CurveBook } from "../../markets/curve-book.js";
import type { AppContext } from "../context.js";
import { marketId } from "../schemas.js";
import { serializeCurve } from "../serialize.js";

/**
 * `GET /v1/curve?market=<id>`: the house maker's latest curve. `stale` is true when the maker has
 * not confirmed it within `maxAgeMs`; a stale curve is not current and its levels are not to be used.
 */
export const registerCurveRoute = (
  app: FastifyInstance,
  ctx: AppContext,
  curves: CurveBook,
): void => {
  const querySchema = z.object({ market: marketId(ctx.config) });
  app.get("/v1/curve", async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid query", issues: parsed.error.issues });
    }
    const held = curves.current(parsed.data.market);
    if (!held) return reply.status(503).send({ error: "no curve has been published yet" });
    return {
      network: ctx.config.NETWORK,
      simulated: !isMainnet(ctx.config),
      ...serializeCurve(held.curve),
      stale: held.stale,
      maxAgeMs: CURVE_MAX_AGE_MS,
    };
  });
};
