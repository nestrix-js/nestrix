import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import { errorGroupsQuery, prefetchPage } from "@/lib/page-queries";

afterEach(() => vi.unstubAllGlobals());

it("asks ahead for what a page opens with, under the page's own key, and not twice", async () => {
  const asked: string[] = [];
  vi.stubGlobal("document", {
    baseURI: "http://nestrix.test/",
    getElementById: () => null,
  });
  vi.stubGlobal("fetch", async (url: string | URL) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ groups: [] }), {
      headers: { "content-type": "application/json" },
    });
  });
  const client = new QueryClient();
  prefetchPage(client, "/errors", "api");
  prefetchPage(client, "/errors", "api");
  prefetchPage(client, "/settings", "api");
  // The Errors page's key: its unused filters are in it, undefined.
  const page = errorGroupsQuery({
    windowMinutes: 15,
    service: "api",
    triage: undefined,
  });
  await vi.waitFor(() =>
    expect(client.getQueryData(page.queryKey)).toEqual({ groups: [] }),
  );
  expect(asked).toHaveLength(1);
  prefetchPage(client, "/", "api");
  await vi.waitFor(() => expect(asked).toHaveLength(4));
  client.clear();
});
