import { createHmac } from "node:crypto";
import type { Config } from "../config.ts";
import { guardedFetch } from "../auth/network.ts";

export type Destination = {
  url: string;
  /** Signs the body. */
  secret: string;
  /** What the receiver asks for besides, such as `Authorization: Splunk …`. */
  header?: { name: string; value: string } | null;
};

/** Posts one signed event to an address a customer gave us. Throws unless it was taken. */
export async function deliver(
  config: Config,
  to: Destination,
  key: string,
  event: object,
): Promise<void> {
  const body = JSON.stringify(event);
  const signature = createHmac("sha256", to.secret).update(body).digest("hex");
  await guardedFetch(config, new URL(to.url), {
    method: "POST",
    body,
    headers: {
      ...(to.header && { [to.header.name]: to.header.value }),
      "Content-Type": "application/json",
      "Idempotency-Key": key,
      "X-Shift-Signature": `sha256=${signature}`,
    },
  });
}

/** Seconds until the next try. Never gives up: a receiver can be away for a weekend. */
export const retryDelay = (failures: number) => Math.min(15 * 60, 2 ** Math.min(failures, 10));
