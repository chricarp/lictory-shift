import { router } from "../routes/kit.ts";

/** What engines call for their models, authenticated by the attempt's own key. */
export const gatewayRoutes = router().basePath("/gateway");
