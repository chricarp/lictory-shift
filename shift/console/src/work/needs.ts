import { useInfiniteQuery } from "@tanstack/react-query";
import { api, read } from "../lib/api.ts";
import type { JobFilter } from "../lib/queries.ts";

export function useNeedsYou({ projectId, mine }: JobFilter = {}) {
  const query = useInfiniteQuery({
    queryKey: ["attention", { projectId, mine }],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.attention.$get(
          { query: { projectId, mine: mine ? "true" : undefined, cursor: pageParam || undefined } },
          { init: { signal } },
        ),
      ),
    getNextPageParam: (page) => page.next,
  });
  const first = query.data?.pages[0];
  return {
    query,
    count: first?.total ?? 0,
    items: query.data?.pages.flatMap((page) => page.items) ?? [],
    causes: first?.causes ?? [],
  };
}
