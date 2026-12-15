import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { systemClock } from "../../engine/clock.js";
import type { DepositSponsorTerms } from "../../rollup/deposit-sponsor.js";
import type { AppContext } from "../context.js";
import { RateLimiter } from "../rate-limit.js";
import { base58Address } from "../schemas.js";
import { submitSchema } from "./desk-availability.js";

const NOT_SWITCHED_ON = "sponsored deposits are not switched on here";

const sponsorSchema = submitSchema;

const returnSchema = z.object({
  key: base58Address,
  owner: base58Address.optional(),
  transaction: submitSchema.shape.transaction,
});

/** The most compute units and the highest price (micro-lamports per unit) `/v1/deposit/terms` advertises: what terminal pages released before the wallet could set them accept. */
const LEGACY_CEILING = 50_000;

/**
 * Sponsored deposits. `terms` says who the sponsor is and what it charges: `/v2/deposit/terms`
 * gives the desk's terms as they are, and `/v1/deposit/terms` the same with the compute unit cap
 * and price advertised no higher than older pages accept (the sponsor's own checks still enforce
 * the configured caps on every request). `sponsor` takes a transaction the wallet has signed, checks
 * it is exactly a deposit, and answers it with the sponsor's signature added as fee payer;
 * `sponsor-return` does the same for the deposit key's return of its USDC. Neither sends
 * anything: the caller does. Each route is limited per network address and per owner (per key on
 * the return).
 */
export const registerDepositSponsorRoutes = (app: FastifyInstance, ctx: AppContext): void => {
  const desk = ctx.depositSponsor;
  const { DEPOSIT_SPONSOR_IP_PER_MINUTE: perIp, DEPOSIT_SPONSOR_OWNER_PER_MINUTE: perOwner } =
    ctx.config;
  const limiters = () => ({
    ip: new RateLimiter(perIp, systemClock),
    owner: new RateLimiter(perOwner, systemClock),
  });
  const depositLimits = limiters();
  const returnLimits = limiters();

  const tooMany = (reply: FastifyReply, waitSeconds: number) =>
    reply
      .status(429)
      .header("retry-after", String(waitSeconds))
      .send({ error: `too many requests: wait ${waitSeconds} s and try again` });

  const answerTerms =
    (advertised: (terms: DepositSponsorTerms) => DepositSponsorTerms) =>
    async (_request: unknown, reply: FastifyReply) => {
      if (!desk) return reply.status(503).send({ error: NOT_SWITCHED_ON });
      return advertised(desk.terms());
    };

  app.get(
    "/v1/deposit/terms",
    { config: { wakes: false } },
    answerTerms((terms) => ({
      ...terms,
      maxComputeUnits: Math.min(terms.maxComputeUnits, LEGACY_CEILING),
      maxMicroLamportsPerCu: Math.min(terms.maxMicroLamportsPerCu, LEGACY_CEILING),
    })),
  );
  app.get(
    "/v2/deposit/terms",
    { config: { wakes: false } },
    answerTerms((terms) => terms),
  );

  app.post("/v1/deposit/sponsor", { config: { wakes: false } }, async (request, reply) => {
    if (!desk) return reply.status(503).send({ error: NOT_SWITCHED_ON });
    const waitIp = depositLimits.ip.hit(request.ip);
    if (waitIp > 0) return tooMany(reply, waitIp);
    const parsed = sponsorSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid request", issues: parsed.error.issues });
    }
    const { owner, transaction } = parsed.data;
    const waitOwner = depositLimits.owner.hit(owner);
    if (waitOwner > 0) return tooMany(reply, waitOwner);
    const answer = await desk.sponsorDeposit(owner, transaction);
    if (!answer.ok) return reply.status(answer.status).send({ error: answer.reason });
    return { transaction: answer.transaction };
  });

  app.post("/v1/deposit/sponsor-return", { config: { wakes: false } }, async (request, reply) => {
    if (!desk) return reply.status(503).send({ error: NOT_SWITCHED_ON });
    const waitIp = returnLimits.ip.hit(request.ip);
    if (waitIp > 0) return tooMany(reply, waitIp);
    const parsed = returnSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid request", issues: parsed.error.issues });
    }
    const { key, owner, transaction } = parsed.data;
    const waitKey = returnLimits.owner.hit(key);
    if (waitKey > 0) return tooMany(reply, waitKey);
    const answer = await desk.sponsorReturn(key, owner, transaction);
    if (!answer.ok) return reply.status(answer.status).send({ error: answer.reason });
    return { transaction: answer.transaction };
  });
};
