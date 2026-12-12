type PageQuery = {
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: (options: { cancelRefetch: false }) => Promise<unknown>;
};

// FlatList may report the end just once for a given content length. Keep the
// intent, not the cursor: a refresh can change the cursor or remove it entirely.
export function createFeedPagination() {
  let queued = false;
  let loading = false;
  return async function loadMore(
    trigger: "end" | "resume" | "manual",
    query: PageQuery,
    enabled: boolean,
  ) {
    if (trigger === "resume" && !queued) return;
    if (
      !query.hasNextPage ||
      loading ||
      query.isFetchingNextPage ||
      (query.isFetchNextPageError && trigger !== "manual")
    ) {
      queued = false;
      return;
    }
    if (!enabled || query.isFetching) {
      queued = true;
      return;
    }
    queued = false;
    // A second end event can arrive before React publishes isFetchingNextPage.
    loading = true;
    try {
      await query.fetchNextPage({ cancelRefetch: false });
    } finally {
      loading = false;
    }
  };
}
