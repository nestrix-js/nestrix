import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import {
  failedRefreshAt,
  formatHm,
  lostConnectionText,
} from "@/lib/connection";

describe("connection banner", () => {
  it("writes the last good time as HH:mm with leading zeros", () => {
    expect(formatHm(new Date(2026, 10, 19, 7, 5).getTime())).toBe("07:05");
    expect(formatHm(new Date(2026, 10, 19, 21, 48).getTime())).toBe("21:48");
  });
  it("names the time of the last good answer", () => {
    const at = new Date(2026, 10, 19, 9, 30).getTime();
    expect(lostConnectionText(at)).toBe(
      "Lost connection to the server, showing data from 09:30",
    );
  });
  it("does not invent a time when no answer ever arrived", () => {
    expect(lostConnectionText(undefined)).toBe("Could not reach the server");
    expect(lostConnectionText(0)).toBe("Could not reach the server");
  });
});

describe("a failed refresh", () => {
  it("is the time of the answer still shown, until a refresh succeeds or the page is left", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const cache = client.getQueryCache();
    let fails = false;
    const page = new QueryObserver(client, {
      queryKey: ["page"],
      queryFn: async () => {
        if (fails) throw new Error("503");
        return 1;
      },
    });
    const never = new QueryObserver(client, {
      queryKey: ["never answered"],
      queryFn: () => Promise.reject(new Error("404")),
    });
    const leave = page.subscribe(() => {});
    const leaveOther = never.subscribe(() => {});
    await page.refetch();
    await never.refetch();
    expect(failedRefreshAt(cache)).toBeUndefined();
    const at = page.getCurrentResult().dataUpdatedAt;
    fails = true;
    await page.refetch();
    expect(failedRefreshAt(cache)).toBe(at);
    fails = false;
    await page.refetch();
    expect(failedRefreshAt(cache)).toBeUndefined();
    fails = true;
    await page.refetch();
    leave();
    expect(failedRefreshAt(cache)).toBeUndefined();
    leaveOther();
    client.clear();
  });
});
