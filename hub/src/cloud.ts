// Retired Cloudflare Container stand-in for the default machine.
// Kept exported only as an inert stub until deployments remove the `CLOUD` Durable Object binding / `containers`
// entry via a `deleted_classes: ["Cloud"]` migration. Never renews its activity timeout.

import { Container } from "@cloudflare/containers";

interface CloudEnv { RUNNER_KEY: string; OP_SERVICE_ACCOUNT_TOKEN: string }

export class Cloud extends Container<CloudEnv> {
  sleepAfter = "1m";

  constructor(ctx: DurableObjectState<{}>, env: CloudEnv) {
    super(ctx, env);
    this.envVars = {
      RUNNER_KEY: env.RUNNER_KEY,
      OP_SERVICE_ACCOUNT_TOKEN: env.OP_SERVICE_ACCOUNT_TOKEN,
      AGENTIX_INSTANCE: "on_demand",
      AGENTIX_STATE: "r2",
    };
  }
}
