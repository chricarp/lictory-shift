import { router } from "./kit.ts";

/** Routes without a signed-in person that authenticate by themselves: webhooks, setup. */
export const publicRoutes = router();
