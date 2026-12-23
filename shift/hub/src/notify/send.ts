import nodemailer from "nodemailer";
import type { Receiver, EventKind } from "@lictory/shift-contracts/notifications";
import { guardedFetch } from "../auth/network.ts";
import { deliver } from "../domain/deliveries.ts";
import { ShiftError, hash, type Hub } from "../domain/core.ts";
import { push } from "./push.ts";

export type Notice = {
  kind: EventKind | "report" | "test";
  title: string;
  link: string;
  items: {
    name: string;
    link: string;
    projectId?: string;
    jobId?: string;
    requestId?: string;
    cause?: string;
  }[];
  count?: number;
  /** The same key while it lasts and when it is over, so a paging service can open and close its own. */
  incident?: { key: string; state: "open" | "resolved" };
};
const SHOWN = 40;
export async function send(
  hub: Hub,
  org: string,
  to: Receiver,
  key: string,
  event: Notice,
  email?: string,
) {
  const config = hub.config;
  const id = hash(key);
  const text = [
    event.title,
    ...event.items.slice(0, SHOWN).map((i) => i.name + " " + i.link),
    ...(event.items.length > SHOWN ? [`and ${event.items.length - SHOWN} more`] : []),
    ...(event.items.length === 1 && event.items[0]?.link === event.link ? [] : [event.link]),
  ].join("\n");
  try {
    switch (to.method) {
      case "email": {
        if (!config.SHIFT_SMTP_URL || !config.SHIFT_SMTP_FROM || !email) throw new Error();
        const url = new URL(config.SHIFT_SMTP_URL);
        const transport = nodemailer.createTransport({
          url: url.href,
          requireTLS: !!url.username,
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000,
        });
        await transport.sendMail({
          from: config.SHIFT_SMTP_FROM,
          to: email,
          subject: "Shift · " + event.title,
          text,
          messageId: `<${id}@${config.SHIFT_SMTP_FROM.split("@")[1]}>`,
        });
        break;
      }
      case "webhook":
        await deliver(config, to, id, { id, ...event });
        break;
      case "push":
        return await push(
          hub,
          org,
          to,
          {
            title: event.title,
            body: event.items
              .slice(0, 5)
              .map((i) => i.name)
              .join(" · "),
            link: event.link,
            count: event.count,
          },
          id,
        );
      case "slack":
      case "teams": {
        const body =
          to.method === "slack"
            ? { text, unfurl_links: false, unfurl_media: false, mrkdwn: false }
            : {
                type: "message",
                attachments: [
                  {
                    contentType: "application/vnd.microsoft.card.adaptive",
                    content: {
                      type: "AdaptiveCard",
                      version: "1.2",
                      body: [{ type: "TextBlock", wrap: true, text }],
                      actions: [{ type: "Action.OpenUrl", title: "Open Shift", url: event.link }],
                    },
                  },
                ],
              };
        await guardedFetch(config, new URL(to.url), {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": id },
          body: JSON.stringify(body),
        });
        break;
      }
    }
    return true;
  } catch {
    // Transport errors can include credentials, subscription URLs or a relay's reply.
    throw new ShiftError(
      "unavailable",
      to.method === "email"
        ? "Email failed. Check the hub’s SMTP settings and retry."
        : to.method === "push"
          ? "Push failed. Check browser permissions or add this device again."
          : "Delivery failed. Check the HTTPS webhook address and retry.",
    );
  }
}
