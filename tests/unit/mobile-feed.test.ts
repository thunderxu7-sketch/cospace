import { describe, expect, it, vi } from "vitest";
import { createFeedPagination } from "../../apps/mobile/src/core/feed-pagination";

function page() {
  return {
    hasNextPage: true,
    isFetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(async () => undefined),
  };
}

describe("mobile feed pagination", () => {
  it("coalesces end events during an equal-length refresh and uses the refreshed cursor once", async () => {
    const load = createFeedPagination();
    const before = { ...page(), items: ["a", "b"], isFetching: true };
    await load("end", before, true);
    await load("end", before, true);
    await load("resume", before, true);
    expect(before.fetchNextPage).not.toHaveBeenCalled();

    let finish!: () => void;
    const fresh = {
      ...page(),
      items: ["new", "a"],
      fetchNextPage: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    expect(fresh.items).toHaveLength(before.items.length);
    const loading = load("resume", fresh, true);
    await load("resume", fresh, true);
    await load("end", fresh, true);
    await load("manual", fresh, true);
    expect(fresh.fetchNextPage).toHaveBeenCalledExactlyOnceWith({
      cancelRefetch: false,
    });
    finish();
    await loading;
    await load("resume", fresh, true);
    expect(fresh.fetchNextPage).toHaveBeenCalledOnce();
  });

  it("drops an obsolete request at the last page and never carries it over to another feed", async () => {
    const load = createFeedPagination();
    const query = page();
    await load("end", { ...query, isFetching: true }, true);
    await createFeedPagination()("resume", query, true);
    await load("resume", { ...query, hasNextPage: false }, true);
    await load("resume", query, true);
    expect(query.fetchNextPage).not.toHaveBeenCalled();
  });

  it("waits for connectivity and focus, ignores pagination in progress and leaves errors for manual retry", async () => {
    const load = createFeedPagination();
    const query = page();
    await load(
      "end",
      { ...query, isFetching: true, isFetchingNextPage: true },
      true,
    );
    await load("resume", query, true);
    await load("end", { ...query, isFetching: true }, true);
    await load("resume", query, false);
    const failed = { ...query, isFetchNextPageError: true };
    await load("resume", failed, true);
    await load("end", failed, true);
    expect(query.fetchNextPage).not.toHaveBeenCalled();
    await load("manual", failed, true);
    expect(query.fetchNextPage).toHaveBeenCalledOnce();
  });
});
