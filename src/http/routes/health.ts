import type { FastifyInstance } from "fastify";
import { isMainnet } from "../../config/config.js";
import { servesAccountDesk } from "../../config/role.js";
import type { AppContext } from "../context.js";

/**
 * With VENUE=rollup the service is healthy when its start-up work is done
 * and its bots are funded, and, while it is awake, when it is also connected
 * to the rollup and every market's price on chain is fresh. An asleep service
 * sends nothing, so stale prices are expected and do not count against it.
 * Until then the answer is 503 with what is missing. This route never wakes
 * the service, so an uptime probe can poll it freely.
 *
 * While awake the answer also carries `trading: { ready, reason? }`, which is
 * not `ok`: a blind hedge or a stopped maker makes it not ready but leaves the
 * status code alone, so a probe does not restart a process that restarting
 * cannot help. A lagging hedge counts as ready. The liquidation keeper is
 * covered through its heartbeat: a stale or missing one makes it not ready. The service alerts on the transition itself. A probe that
 * should page on it reads `/v1/health/trading`, which answers 503 while an
 * awake service is not ready and 200 otherwise.
 */
export const registerHealthRoute = (app: FastifyInstance, ctx: AppContext): void => {
  // Whether the process answers, and nothing else: no price, rollup or start-up state is read, so a
  // probe that restarts on it restarts only a process that cannot respond.
  app.get("/v1/health/live", { config: { wakes: false } }, async () => ({ ok: true }));

  app.get("/v1/health", { config: { wakes: false } }, async (_request, reply) => {
    const base = {
      venue: ctx.config.VENUE,
      network: ctx.config.NETWORK,
      awake: ctx.activity.awake,
      ...(ctx.config.SIM_ROLE === "combined" ? {} : { role: ctx.config.SIM_ROLE }),
      ...(isMainnet(ctx.config) && servesAccountDesk(ctx.config.SIM_ROLE)
        ? { gate: ctx.config.GATE_OPEN ? "open" : "invite-only" }
        : {}),
    };
    const trading = ctx.activity.awake ? ctx.trading?.() : undefined;
    const tradingField = trading ? { trading } : {};
    if (!ctx.readiness) return { ok: true, ...base, ...tradingField };
    const readiness = ctx.readiness();
    const started = ctx.startUp?.ready ?? true;
    const reason =
      ctx.startUp?.problem ?? ctx.activity.wakeFailure ?? (started ? null : "starting up");
    const ok =
      reason === null &&
      readiness.botsFunded &&
      (!ctx.activity.awake || (readiness.connected && readiness.pricesFresh));
    return reply
      .status(ok ? 200 : 503)
      .send({ ok, ...base, ...readiness, ...tradingField, ...(reason === null ? {} : { reason }) });
  });

  // For a probe that pages on a status code: 503 while an awake service is not quoting under a working hedge,
  // and while an asleep one still holds a hedge position nobody manages.
  app.get("/v1/health/trading", { config: { wakes: false } }, async (_request, reply) => {
    const trading = ctx.activity.awake ? ctx.trading?.() : ctx.tradingWhileAsleep?.();
    return reply.status(trading && !trading.ready ? 503 : 200).send({
      awake: ctx.activity.awake,
      ready: trading?.ready ?? true,
      ...(trading?.reason === undefined ? {} : { reason: trading.reason }),
    });
  });
};
