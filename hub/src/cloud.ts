// The stand-in for the default machine (2026-12-03, cloud-move): the same runtime image as the everyday container,
// run as a Cloudflare Container when the default machine has been gone 3 minutes. The Hub calls `start()` on the
// instance named after the machine (`CLOUD.idFromName(machine)`). It has no ports: the runner inside dials
// /exec/<machine>?on_demand=1 like any runner, aligns itself from the `environment` config, and leaves by itself
// once it has handed its work back (entrypoint.sh stops the container), so it is never stopped for being idle.

import { Container } from "@cloudflare/containers";

interface CloudEnv { RUNNER_KEY: string; OP_SERVICE_ACCOUNT_TOKEN: string }

export class Cloud extends Container<CloudEnv> {
  sleepAfter = "1h";

  constructor(ctx: DurableObjectState<{}>, env: CloudEnv) {
    super(ctx, env);
    this.envVars = {
      RUNNER_KEY: env.RUNNER_KEY,
      OP_SERVICE_ACCOUNT_TOKEN: env.OP_SERVICE_ACCOUNT_TOKEN,
      AGENTIX_INSTANCE: "on_demand",
      AGENTIX_STATE: "r2",
    };
  }

  /** No request ever reaches it, so idleness says nothing: it runs until the runner hands off. */
  override async onActivityExpired(): Promise<void> {
    this.renewActivityTimeout();
  }
}
